import jwt from 'jsonwebtoken';
import {
  checkUtsSocketRevocation,
  nextUtsSocketAlarm,
  recheckUtsSockets,
  revalidateUtsSocket,
  utsSocketAuthorizationExpired,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketRecordFromHeaders,
} from '../../uts-socket-revocation.js';
import { closeWebSocketQuietly } from '../../shared/websocket-close.js';
import type { AwsEgressProof } from '../../egress/aws-egress-identity.js';
import { awsStackProxyGrantSchema } from '@kilocode/worker-utils/aws-stack-proxy';
import type {
  AwsNetworkSecretDecision,
  AwsNetworkSecretRequest,
} from '../../egress/aws-network-secret-admission.js';
import { networkSecretProviderError } from '@kilocode/worker-utils/network-secrets';
import type { AwsScmAdmission } from '../../egress/aws-scm-admission.js';
import { createAwsSandboxEgress } from '../../egress/aws-sandbox-context.js';
import { assertContainerAccountAvailable } from '../../container-account-admission.js';
import { billingFailureFromAdmission } from '../../billing-failure.js';
import { isContainersLaunchInterrupted } from '../../sandbox-containers/launch-interrupted.js';
import {
  parseRuntimeHarness,
  REVIEW_PUBLICATION_HEADER,
  REVIEW_PUBLICATION_VERSION,
  RUNTIME_HARNESS_HEADER,
  RUNTIME_HARNESSES,
  RUNTIME_INSTRUCTIONS_HEADER,
  RUNTIME_INSTRUCTIONS_VERSION,
  RUNTIME_WEB_SEARCH_HEADER,
  RUNTIME_WEB_SEARCH_VERSION,
  type RuntimeHarness,
  WORKSPACE_CONFIGURATION_HEADER,
  WORKSPACE_CONFIGURATION_VERSION,
  WORKTREE_RUNTIME_HEADER,
  WORKTREE_RUNTIME_VERSION,
} from '../../shared/control-plane-runtime-contract.js';
import {
  acceptRuntimeContract,
  canShareLegacyRepositoryCredentials,
  readRuntimeContract,
  resetRuntimeContract,
  runtimeSpecForContract,
} from './runtime-contract.js';
import {
  markRuntimeProxyOriginAllocation,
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
import {
  verifiedVercelSandboxIdentityContract,
  VercelScmContainmentError,
} from '../../scm-broker/vercel-identity.js';
import type {
  ControlPlaneScmForwardAdmission,
  ControlPlaneScmForwardAdmissionResult,
} from '../../shared/control-plane-protocol.js';
import {
  WRAPPER_DISCONNECTED,
  WRAPPER_NOT_CONNECTED,
  WRAPPER_REQUEST_TIMED_OUT,
  WRAPPER_WRITE_FAILED,
} from './wrapper-control-errors.js';
import {
  CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV,
  commitReadTimeoutSubtypeEnabled,
} from '../../shared/runtime-environment.js';
import { z } from 'zod';
import {
  ALARM_FAILURE_BACKOFF_MS,
  SANDBOX_ALARM_OBLIGATIONS,
  nextAlarmAfterFailure,
  pruneExpiredBackoff,
  type AlarmCandidate,
  type SandboxAlarmObligation,
} from '../alarm-failure-backoff.js';
import {
  firstAlarmAt,
  MAINTENANCE_ALARM_AT_KEY,
  runSocketOnlyAlarm,
  saveMaintenanceAlarmAt,
} from '../socket-alarm.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  readWorkspaceSnapshotRaw,
  sameWorkspaceSnapshotIdentity,
  workspaceSnapshotIdentity,
  workspaceSnapshotIdentitySchema,
  workspaceSnapshotStatus,
  type WorkspaceSnapshotIdentity,
  type WorkspaceSnapshotStatus,
  workspaceSnapshotsEnabled,
  selectWorkspaceSnapshotResult,
  snapshotRestorePending,
  workspaceSnapshotFrame,
  captureIdleWorkspaceSnapshot,
  WORKSPACE_SNAPSHOT_IDLE_MS,
  writeWorkspaceSnapshotAllocation,
  clearWorkspaceSnapshotAllocation,
  pendingWorkspaceRestore,
  deleteWorkspaceSnapshot,
  fenceWorkspaceSnapshot,
  workspaceSnapshotIdleAt,
  workspaceSnapshotOwner,
  workspaceSnapshotRestoreSkip,
  workspaceSnapshotRoutesEligible,
  liveWorkspaceRoutes,
  markWorkspaceSnapshotPrepared,
  retainedWorkspaceRestore,
  discardedWorkspaceDisk,
  WORKSPACE_SNAPSHOT_TTL_MS,
  type WorkspaceSnapshotSelectionReason,
} from './workspace-snapshot.js';
import { commandFailureNote, promptWithCommandFailureNote } from './command-failure-note.js';
import {
  retainedWorkspaceReleaseBlocker,
  retainedWorkspaceReleaseMs,
} from './retained-workspace-release.js';
import type { CustomerBillingFailure } from '@kilocode/session-ingest-contracts';
import {
  CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT,
  codeReviewPublicationResultSchema,
  gitLabReviewRecoveryWarningSchema,
  nativeBillingStopRequestSchema,
  reviewPublicationRecoveryProviderSchema,
  type NativeBillingStopRequest,
} from '../../shared/control-plane-protocol.js';
import { stubRetryForDeadline, withCallScope, withTimeout } from '@kilocode/worker-utils';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { logRuntimeProxyReceipt } from '../../runtime-credential-proxy-receipt.js';
import {
  clearNativeBillingAdmissionDeadline,
  storedNativeBillingAdmissionDeadlineAt,
  nativeBillingAdmissionDeadlineAt,
} from './native-billing-admission.js';
import { egressPolicySchema, type EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import { CloudAgentRunContainerSchema } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import {
  buildWorkspaceSandboxBillingInput,
  parseSandboxBillingInput,
  SANDBOX_USAGE_SKUS,
  type SandboxBillingInput,
} from '../../container-usage-context.js';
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
import {
  isInteractiveSessionOrigin,
  NATIVE_WAKEUP_DENIALS,
} from '../../shared/control-plane-permission.js';
import {
  CLOUD_WAKEUP_CAPABILITY,
  CLOUD_WAKEUP_HEADER,
  type CloudWakeupCommand,
  type CloudWakeupReply,
} from '../../shared/cloud-wakeup.js';
import { createSandboxWakeupPolicy } from './wakeup-policy.js';
import { isCloudWakeupEnabledForOrg } from '../../cloud-wakeup-rollout.js';
import { getContainerCapacityFailureReason } from '../../container-concurrency.js';
import {
  generateSandboxCredential,
  hashSandboxCredential,
  mintSandboxLaunchCredential,
  parseSandboxLaunchBearer,
  sandboxCredentialMatchesHash,
  verifySandboxLaunchCredential,
} from '../../sandbox-control/credential.js';
import { rejectSandboxWrapperUpgrade } from '../../sandbox-control/socket-admission.js';
import { SandboxProviderBindingSchema } from '../../sandbox-provider-binding.js';
import {
  getAwsEc2AllocationInstanceType,
  getSandboxAllocationInstance,
  getSandboxAllocationProvider,
  getSandboxAllocationResources,
  normalizeSandboxAllocation,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import { DEADLINE_MS, leaseAtLeastMs } from '../../sandbox-control/deadlines.js';
import { RetiredSandboxProviderError } from '../../sandbox-control/retired-cloudflare-provider.js';
import {
  sandboxProviderConfigurationSchema,
  ProviderCreationError,
  SandboxNetworkPolicyError,
  ProviderSnapshotCreationError,
  snapshotStartsDuringCreate,
  type ProviderAdapter,
  type ProviderAllocationIntent,
  type ProviderCreateIntent,
  type ProviderLaunchOptions,
  type ProviderLaunchResult,
  type ProviderStartSource,
  type ProviderStartupCommand,
  type SandboxProviderConfiguration,
} from '../../sandbox-control/provider.js';
import {
  vercelProviderLocatorSchema,
  type VercelProviderLocator,
} from '../../sandbox-control/vercel-provider.js';
import { buildControlWrapperLaunchEnv } from '../../sandbox-control/wrapper-launch-env.js';
import { downloadedStartup } from '../../sandbox-control/downloaded-startup.js';
import {
  newSandboxHarness,
  selectStartup,
  type StartupCohortContext,
} from '../../sandbox-control/startup-selection.js';
import {
  STARTUP_FAILURES,
  type StartupFailureCode,
} from '../../sandbox-control/startup-failure.js';
import type { GrantDiagnostic } from '../../sandbox-control/grant-diagnostic.js';
import {
  deleteWorkspaceNetworkSecretGrants,
  replaceWorkspaceNetworkSecretGrants,
  readWorkspaceNetworkSecretGrants,
  routeNetworkSecretSnapshot,
  deleteNetworkSecretSnapshot,
} from './network-secret-snapshot.js';
import {
  networkSecretEnvironment,
  networkSecretGrantsSchema,
  networkSecretInfrastructureUrls,
  type NetworkSecretGrant,
} from '../../network-secrets/grants.js';
import { NetworkSecretConfigurationError } from '../../network-secrets/errors.js';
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
import {
  resolveSandboxIdClass,
  sandboxKindMatchesKey,
  type SandboxKind,
} from '../../sandbox-placement.js';
import { sessionDoName } from '../../session-identity.js';
import {
  bindWithinDeadline,
  type HostedLeaseDecision,
  type SessionSyncLeaseBindResult,
} from '../../session-sync-hosted-lease.js';
import { logger } from '../../logger.js';
import type { PreviewTunnelDemandResult } from '../../preview-tunnel/tunnel-demand.js';
import {
  diagnosticCause,
  logAlarmSchedule,
  logControlDiagnostic,
  type ControlDiagnosticFields,
} from '../../sandbox-control/diagnostics.js';
import { commandFailureDiagnostic } from '../../sandbox-control/command-failure-diagnostic.js';
import {
  getWorktreeCredentialContainment,
  type CredentialContainmentRequirements,
} from '../../sandbox-control/credential-containment.js';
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
  retireAcceptedHandlesSync,
  type ScopeBackingAnswer,
  type ScopeHandleResolution,
} from './accepted-handles.js';
import { markLastSentHandle, readLastSentHandleDigest } from './scope-handle-delivery.js';
import type { RuntimeTokenDestination } from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  memberHandleForSession,
  selectHandoffCandidate,
  setAllMemberHandles,
  sharedCanonicalHandleSurvivesRelease,
  type HandoffMemberState,
} from './scope-handle-rotation.js';
import { isActiveScopeMember } from './scope-view.js';
import {
  canonicalMintKey,
  CanonicalHandleMinter,
  clearRuntimeProxyMembers,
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
import { buildScopeGrantView, type ScopeGrantView } from './scope-view.js';
import type {
  RuntimeProxyGrantIssuance,
  RuntimeProxyIssuance,
} from '../../runtime-credential-proxy-rpc.js';
import { readScopeGrantView } from './scope-view-store.js';
import {
  SANDBOX_CONTROL_ATTACH_TIMEOUT_MS,
  worktreeDeleteResultSchema,
  worktreePrepareDeletionResultSchema,
  type SessionAttachPayload,
} from '../../shared/sandbox-control-protocol.js';
import { MCPServerConfigSchema } from '../../persistence/schemas.js';
import {
  McpAttachValidationError,
  McpConfigurationError,
  mcpConfigurationFailureReason,
  mcpValidationMessage,
  materializeMcpServers,
  parseSessionAttachMcpServers,
  type CliMcpServer,
} from '../../mcp-config.js';
import {
  attachmentSpecFromRouteSpec,
  projectRuntimeProfileFields,
  workspaceConfigFromSpec,
} from '../../shared/workspace-config.js';
import {
  PreviewServicesScanSchema,
  type ListPreviewServicesOutput,
} from '../../shared/preview-services.js';
import {
  CONTROL_PLANE_ALLOCATION_ID_ENV,
  CONTROL_PLANE_PROTOCOL_VERSION,
  CONTROL_PLANE_REQUEST_TIMEOUT_MS,
  CONTROL_PLANE_WORKTREE_GIT_TIMEOUT_MS,
  controlPlaneAnswerPayloadSchema,
  controlPlaneCancelWorkspacePayloadSchema,
  controlPlaneDeliverPayloadSchema,
  controlPlaneKiloRequestInputSchema,
  SANDBOX_PROCESS_INVENTORY_MAX,
  controlPlanePrepareInputSchema,
  controlPlaneRouteSpecSchema,
  controlPlaneSessionCredentialsPayloadSchema,
  type ControlPlaneGitSigning,
  controlPlaneSessionRefPayloadSchema,
  controlPlaneReleasePayloadSchema,
  controlPlaneTerminalInputSchema,
  controlPlaneWorktreeCaptureInputSchema,
  controlPlaneWorktreeDeletionPayloadSchema,
  controlPlaneWorkspaceStoppedPayloadSchema,
  controlPlaneWrapperFrameSchema,
  type AttachmentSpec,
  type ControlPlaneAnswerPayload,
  type ControlPlaneCancelWorkspacePayload,
  type ControlPlaneCancelWorkspaceResult,
  type ControlPlaneCommandFailure,
  type ControlPlaneControlResult,
  type ControlPlaneCredentialSource,
  type ControlPlaneDeliverPayload,
  type ControlPlaneDeliverResult,
  type ControlPlaneDispatchResult,
  type ControlPlaneEventsNotification,
  type ControlPlaneFailureReason,
  type ControlPlaneKiloRequestInput,
  type ControlPlaneOutcome,
  type ControlPlaneOutcomeDiagnostic,
  type ControlPlaneRequestError,
  type ControlPlaneRouteSpec,
  type ControlPlaneSandboxRequestFrame,
  sandboxPrepareResultSchema,
  sandboxPrepareSpecSchema,
  sandboxPrepareCredentialsSchema,
  type SandboxPrepareCredentials,
  type SandboxPrepareSpec,
  type ControlPlaneRouteUpdate,
  type ControlPlaneRouteNotification,
  type ControlPlaneRouteView,
  type ControlPlaneSessionCredentialsPayload,
  type ControlPlaneSessionRefPayload,
  type ControlPlaneReleasePayload,
  type ControlPlaneStatusResult,
  type ControlPlaneTerminalInput,
  type ControlPlaneWorktreeCaptureInput,
  type ControlPlaneWrapperFrame,
  type ControlPlaneWorkspaceStoppedPayload,
  type ControlPlaneWorkspaceFailureSubtype,
  type WorkspaceConfig,
} from '../../shared/control-plane-protocol.js';
import {
  controlPlaneWorktreeGitInputSchema,
  type ControlPlaneWorktreeGitInput,
} from '../../shared/worktree-git-operations.js';
import {
  CONTROL_PLANE_TIMERS,
  resolveControlPlaneTimers,
  sandboxIdlePolicyForOrigins,
} from '../../shared/control-plane-timers.js';
import {
  controlPlaneSandboxSelectionSchema,
  type ControlPlanePrepareInputWithSelection,
  type ControlPlaneSandboxSelection,
} from '../session/sandbox-selection.js';
import { agentSandboxProviderSchema, type AgentSandboxProvider, type Env } from '../../types.js';
import { sandboxSessionPeerNamespace } from '../peer-bindings.js';
import {
  OrganizationAccessRevokedError,
  OrganizationMembershipUnavailableError,
  workerOrganizationMembershipReader,
  type OrganizationMembershipReader,
} from './organization-membership.js';
import migrations from './drizzle/migrations';
import {
  CREATE_ATTEMPT_LIMIT,
  connectionMatches,
  initialAllocationState,
  nextAllocationAlarmAt,
  reduceAllocation,
  type AllocationEffect,
  type AllocationEvent,
  type AllocationState,
  type AllocationView,
  type SandboxTimers,
} from './allocation.js';
import {
  deleteRoute,
  stopAllocationRoutes,
  earliestRouteDeadlineAt,
  ensureRoute,
  failRoute,
  failCurrentAttempt,
  failExpiredRoutes,
  failReadyRoutesForScope,
  grantIssueFailure,
  isCurrentPreparingAttempt,
  listRoutes,
  notifyPreparingRoutes,
  notifyReadyRoutes,
  notifyWorkspacePreparationSettled,
  onRouteFailed,
  onRouteProgress,
  onRouteReady,
  onWrapperConnected,
  pendingRouteDeadlineAt,
  readRoute,
  routeRetryAllowed,
  routeView,
  writeRoute,
  type RouteContext,
  type RouteGrantIssue,
  type RoutePreparationProgress,
  type RouteRecord,
} from './routes.js';
import {
  allocation as allocationTable,
  networkSecretSnapshots,
  routes as routesTable,
} from './sqlite-schema.js';
import {
  credentialRenewalDueAt,
  nextCredentialRenewalAt,
  pruneCredentialRenewalRetries,
  type CredentialRenewalRetries,
} from './credential-renewal.js';
import {
  listScopeGrants,
  readScopeGrant,
  retireScopeGrants,
  scopeGrantId,
  writeScopeGrant,
} from './scope-grants.js';
import { buildFrameEnv } from './frame-env.js';
import {
  beginRepositoryLaunch,
  confirmRepositoryLaunch,
  readRepositoryLaunch,
  recordRepositoryLaunch,
} from './repository-launch.js';
import {
  environmentLaunchCandidate,
  workspaceEnvironmentLaunchCandidate,
  environmentSnapshotDecision,
  environmentSnapshotStartBlock,
  ENVIRONMENT_SNAPSHOT_MESSAGES,
  lookupEnvironmentSnapshot,
  type EnvironmentLaunchCandidate,
  type EnvironmentLookup,
  type EnvironmentSnapshotBlock,
} from './environment-snapshot-launch.js';
import {
  snapshotStartFailureIsPermanent,
  type SnapshotRestoreRequest,
  type SnapshotStartFailureReason,
} from '../../sandbox-control/snapshots.js';
import {
  environmentReferenceSchema,
  type SessionEnvironmentReference,
} from '../../environment-build/reference.js';
import {
  environmentWorkspaceDirectory,
  ISOLATED_CONTAINER_WORKSPACE_PATH,
} from '../../shared/environment-workspace.js';
import {
  beginWorktreeDeletion,
  controlPlaneWorktreeDeletionInputSchema,
  finishWorktreeDeletion,
  loadWorktreeDeletionJournal,
  persistWorktreeDeletionManifest,
  WORKTREE_DELETION_PREFIX,
  WorktreeDeletionIncompleteError,
  worktreeOwnedRoutes,
  type ControlPlaneWorktreeDeletionInput,
  type WorktreeDeletionPlan,
} from './worktree-deletion.js';
import { projectAllocationStatusSnapshot } from './status-snapshot.js';
import {
  readObservedRuntimeVersions,
  readRuntimeIdentity,
  resetRuntimeIdentity,
  writeRuntimeIdentity,
} from './runtime-identity.js';
import {
  hasPreviewWorkspaceBinding,
  resolvePreviewTarget,
  type PreviewSandboxScope,
  type PreviewTargetResult,
} from './preview-target.js';
import {
  SandboxRuntimeVersionSchema,
  type SandboxStatusSnapshot,
} from '../../shared/sandbox-status.js';
import {
  createSandboxNotificationDispatcher,
  type SandboxNotification,
  type WorkspaceArtifactsChanged,
} from './notifications.js';
import {
  createWorkspaceArtifactIndex,
  type WorkspaceArtifactIndex,
} from './workspace-artifacts.js';
import {
  workspaceArtifactIdentitySchema,
  WORKSPACE_ARTIFACT_RESERVATION_TTL_MS,
  type CommitWorkspaceArtifactResult,
  type DeleteWorkspaceArtifactForUserResult,
  type DeleteWorkspaceArtifactResult,
  type ReserveWorkspaceArtifactUploadResult,
  type WorkspaceArtifactCommitInput,
  type WorkspaceArtifactDeleteInput,
  type WorkspaceArtifactEntryLookup,
  type WorkspaceArtifactIdentity,
  type WorkspaceArtifactList,
  type WorkspaceArtifactReserveInput,
} from '../../shared/workspace-artifacts.js';
import type {
  WorkspaceBillingProjection,
  WorkspaceRuntimeStatus,
} from '../../shared/workspace-runtime-status.js';
import { getWorktreeWorkspacePath } from '../../workspace.js';
import {
  WorkspaceSpecConflictError,
  adoptWorkspaceSpec,
  beginWorkspacePrepare,
  completeWorkspacePrepare,
  failWorkspacePrepare,
  hasWorkspaceLayers,
  isSandboxV1Workspace,
  markWorkspaceDeleted,
  markWorkspacePrepareFailed,
  markWorkspaceStopped,
  readWorkspaceSpec,
  recordWorkspacePrepareSpec,
  workspaceIdleTimeoutMs,
  workspacePrepareDeadlineAt,
  workspaceSpecSnapshotOwner,
  workspaceSpecPayloadSchema,
  patchWorkspaceLabel,
  type WorkspaceSpecPayload,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';
import {
  abandonSandboxProcesses,
  acknowledgeSandboxProcessSignal,
  classifySandboxProcessStart,
  clearSandboxProcessSignal,
  deleteSandboxProcess,
  deleteSandboxProcesses,
  listSandboxProcesses,
  liveSandboxProcesses,
  markSandboxProcessRunning,
  pendingSandboxProcessSignals,
  readSandboxProcess,
  recordSandboxProcessExit,
  recordSandboxProcessOutput,
  recordSandboxProcessSignal,
  recordSandboxProcessStart,
  reconcileSandboxProcesses,
  type SandboxProcessRecord,
} from './sandbox-processes.js';
import { SandboxFileTransfers } from './sandbox-files.js';
import {
  issueWorkspacePrepareGrant,
  readWorkspacePrepareGrant,
  revokeWorkspacePrepareGrant,
  workspacePrepareGrantExpired,
} from './workspace-grant.js';
import {
  createSharedWorktreeChanges,
  worktreeSubscriberKey,
  type SharedWorktreeChangesInput,
} from './worktree-changes.js';
import { serveHistoryPage, serveRecentHistory, type HistoryPageSession } from './history-pages.js';
import { createWorkspaceHistoryReader, readWorkspaceHistorySessions } from './workspace-history.js';
import { getPgDb } from '../../db/pg.js';
import { V1Failure } from '../../v1/errors.js';
import { serveTransferGrant } from './transfer-grants.js';
import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  RefreshWorktreeChangesOutput,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { WorktreeRecovery } from '../../shared/worktree-changes-wire.js';
import type { WorktreeChangeStates } from '../session/worktree-changes.js';
import type { WorktreeChangesReady } from '../worktree-changes-ready.js';
import type { WorktreeChangesContext } from '../../sandbox-session/worktree-changes.js';
import {
  buildNativeEgressAllowlist,
  matchesActiveEgressPolicy,
} from '../../sandbox-control/egress-policy.js';
import { nativeEgressAllowlistSchema } from '../../sandbox-control/egress-policy.js';
import { ByocVercelProviderError, type ByocVercelSource } from '../../byoc/vercel-provider.js';
import { createProviderAdapter, type StoredProviderPin } from './provider-adapters.js';
import {
  providerDeadline,
  validateProviderHello,
  reconcileProviderLaunch,
  type ProviderHelloAdmission,
  type ProviderHelloDecision,
} from './provider-lifecycle.js';
import { providerFailureReason } from '../../sandbox-control/provider-failure.js';
import { RuntimeReleaseStorageError } from '../../sandbox-control/runtime-release-loader.js';
import { NativeStartupProbeTimeoutError } from '../../sandbox-control/cloudflare-containers-provider.js';
import {
  egressRequestSupported,
  providerSupports,
  type EgressRequest,
} from '@kilocode/worker-utils/sandbox-provider-capabilities';
import {
  SNAPSHOT_VALIDATOR_REF_KEY,
  snapshotValidatorAllocation,
  snapshotValidatorInputSchema,
  type SnapshotValidatorInput,
} from './snapshot-validator.js';

import { readSentryIdentity, sentryIdentityFromBilling } from '../../sentry-identity.js';

const GENERATION_KEY = 'control_plane_generation';
const GENERATION = 2;
const WORKSPACE_ARTIFACT_ORPHAN_SWEEP_DELAY_MS = 60_000;
const WORKSPACE_ARTIFACT_ORPHAN_SWEEP_BATCH = 100;
const CREDENTIAL_HASH_KEY = 'wrapper_credential_hash';
const RUNTIME_HARNESS_KEY = 'runtime_harness';
const OWNER_KEY = 'control_plane_owner';
/** Durable workspace Stop epoch/at, shared by every route on this sandbox. */
const COMPUTE_ADMISSION_CHECK_KEY = 'workspace_compute_admission_check';
const COMPUTE_ADMISSION_INTERVAL_MS = 60_000;
const COMPUTE_ADMISSION_TIMEOUT_MS = 3_000;
const COMPUTE_ADMISSION_RETRY_MS = 5_000;
const COMPUTE_ADMISSION_RETRY_WINDOW_MS = 20_000;
const WORKSPACE_PROVIDER_LEASE_KEY = 'workspace_provider_lease';

type WorkspaceProviderLease = {
  allocationId: string;
  expiresAt?: number;
  retryUntil?: number;
};
const WORKSPACE_STOP_KEY = 'control_plane_workspace_stop';
const WORKSPACE_RECONNECT_RETRY_KEY = 'control_plane_workspace_reconnect_retry';
type WorkspaceReconnectRetry = {
  allocationId: string | null;
  connectionId: string | null;
  providerRef: string | null;
  lastFrameAt: number;
  retries: number;
  nextAt: number;
};
const RETAINED_WORKSPACE_DELETION_KEY = 'retained_workspace_deletion';
const RETAINED_WORKSPACE_RELEASE_KEY = 'retained_workspace_release';
const WORKSPACE_DELETION_RETRY_AT_KEY = 'workspace_deletion_retry_at';
/** Bounded retry of an unattended release: 15 s, doubling to 5 minutes. */
const RETAINED_WORKSPACE_RELEASE_RETRY_BASE_MS = 15_000;
const RETAINED_WORKSPACE_RELEASE_RETRY_MAX_MS = 5 * 60_000;
/**
 * An immediate deletion owned by Start fresh or a deleted workspace. It is the
 * only record that blocks a create from reusing the retained disk.
 */
const retainedWorkspaceDeletionSchema = z.object({
  generation: z.string(),
  allocationId: z.string().nullable(),
  retryAt: z.number(),
});
type RetainedWorkspaceDeletion = z.infer<typeof retainedWorkspaceDeletionSchema>;
/**
 * The unattended release. It is separate from the deletion record so the grace
 * period never blocks a create: a resume before expiry cancels this timer and
 * reuses the retained disk. `allocationId` is the provider's allocation that
 * used the disk, so a newer allocation with the same generation keeps it.
 */
const retainedWorkspaceReleaseSchema = z.object({
  generation: z.string(),
  allocationId: z.string(),
  scheduledAt: z.number(),
  dueAt: z.number(),
  /** The next attempt instant: `dueAt` until the first attempt starts. */
  retryAt: z.number(),
  /** Set once a destroy attempt starts; the release is no longer cancellable. */
  startedAt: z.number().optional(),
  /** Attempts made, which bound the retry backoff. */
  attempts: z.number().optional(),
});
type RetainedWorkspaceRelease = z.infer<typeof retainedWorkspaceReleaseSchema>;
const PENDING_WORKSPACE_STOP_PREFIX = 'control_plane_pending_workspace_stop/';

const pendingWorkspaceStopRecordSchema = z.object({
  payload: controlPlaneWorkspaceStoppedPayloadSchema,
  dueAt: z.number().int().nonnegative(),
});

type PendingWorkspaceStopRecord = z.infer<typeof pendingWorkspaceStopRecordSchema>;

const workspaceStopSchema = z.object({
  epoch: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
  retainedDisk: z.object({ providerRef: z.string(), allocationId: z.string() }).optional(),
});

type WorkspaceStop = z.infer<typeof workspaceStopSchema>;
const COMMAND_FAILURE_NOTE_KEY_PREFIX = 'command_failure_note:';

type PendingCommandFailureNote = { attemptId: string; note: string };

const ALLOCATION_ROW_ID = 'current';

export type EnsureAllocationInput = {
  byoc?: ByocVercelSource;
  provider?: AgentSandboxProvider;
  allocationName?: string;
  configuration?: SandboxProviderConfiguration;
  locator?: VercelProviderLocator;
  billing?: SandboxBillingInput;
  containment?: CredentialContainmentRequirements;
  sandboxKind?: SandboxKind;
  egressMode?: EgressMode;
  egressAllowlist?: string[];
  egressAudit?: boolean;
};

/** The internal provider a required public provider maps to. */
function internalWorkspaceProvider(
  provider: 'aws-ec2' | 'vercel' | 'kilo-managed'
): AgentSandboxProvider {
  return provider === 'kilo-managed' ? 'cloudflare-containers' : provider;
}

const wrapperSocketAttachmentSchema = z.object({
  credential: z.string().nullable(),
  helloDeadlineAt: z.number().finite().nonnegative().optional(),
  allocationId: z.string().optional(),
  connectionId: z.string().optional(),
  wrapperId: z.string().optional(),
  heartbeatAck: z.literal(true).optional(),
  workspaceSnapshots: z.literal(true).optional(),
  cloudWakeups: z.literal(true).optional(),
  redactsNamedSecrets: z.literal(true).optional(),
  installsSkillsSh: z.literal(true).optional(),
  worktreeGit: z.literal(true).optional(),
  startCommands: z.literal(true).optional(),
  transferGrants: z.literal(true).optional(),
  previewTunnel: z.literal(true).optional(),
  supportsGitSigning: z.literal(true).optional(),
  workspaceConfiguration: z.literal(true).optional(),
  runtimeInstructions: z.literal(true).optional(),
  runtimeWebSearch: z.literal(true).optional(),
  runtimeCapability: z.literal('worktree').optional(),
  runtimeHarness: z.enum(RUNTIME_HARNESSES).optional(),
  /** The wrapper advertised review-publication target support on the upgrade. */
  reviewPublication: z.literal(true).optional(),
  kiloCliVersion: SandboxRuntimeVersionSchema.optional(),
  wrapperVersion: SandboxRuntimeVersionSchema.optional(),
  billingCheckedAt: z.number().finite().nonnegative().optional(),
});
type WrapperSocketAttachment = z.infer<typeof wrapperSocketAttachmentSchema>;

const WRAPPER_BILLING_CHECK_MS = 30_000;

function runtimeHarnessField(runtimeHarness: RuntimeHarness | undefined) {
  return runtimeHarness === undefined ? {} : { runtimeHarness };
}

async function readStoredOwner(storage: DurableObjectStorage): Promise<string | null> {
  const stored = await storage.get<string>(OWNER_KEY);
  return typeof stored === 'string' && stored.length > 0 ? stored : null;
}

/** Separates an old wrapper from a decrypt/parse failure; both fail the attempt. */
type PrepareFrameMaterializationStage =
  | 'wrapper_redaction_unsupported'
  | 'wrapper_skills_sh_unsupported'
  | 'frame_materialization_failed';

class PrepareFrameMaterializationError extends Error {
  constructor(
    readonly stage: PrepareFrameMaterializationStage,
    readonly sourceErrorName?: string
  ) {
    super('session.prepare frame materialization failed');
    this.name = 'PrepareFrameMaterializationError';
  }
}

type MaterializedPrepareFrame =
  | { type: 'session.prepare'; spec: ControlPlaneRouteSpec }
  | { type: 'session.attach'; spec: AttachmentSpec; workspace: WorkspaceConfig };

/** A workspace tail descriptor exists but cannot be used. The descriptor is retained. */
type WorkspaceSnapshotFailureReason =
  | Exclude<WorkspaceSnapshotSelectionReason, 'missing' | 'selected'>
  | 'unsupported';

class WorkspaceSnapshotLaunchError extends Error {
  constructor(
    readonly reason: WorkspaceSnapshotFailureReason,
    readonly detail: string
  ) {
    super('Workspace snapshot cannot start');
    this.name = 'WorkspaceSnapshotLaunchError';
  }
}

/** A required environment snapshot is missing, building, failed or unsupported. */
class EnvironmentSnapshotRequiredError extends Error {
  constructor(readonly block: EnvironmentSnapshotBlock) {
    super('Environment snapshot required');
    this.name = 'EnvironmentSnapshotRequiredError';
  }
}

type EnvironmentSnapshotUnusableReason =
  | 'provider_no_snapshots'
  | 'not_isolated'
  | 'provider_mismatch';

const ENVIRONMENT_SNAPSHOT_UNUSABLE_DETAIL: Record<EnvironmentSnapshotUnusableReason, string> = {
  provider_no_snapshots: ENVIRONMENT_SNAPSHOT_MESSAGES.unsupported,
  not_isolated: ENVIRONMENT_SNAPSHOT_MESSAGES.newSession,
  provider_mismatch: ENVIRONMENT_SNAPSHOT_MESSAGES.providerMismatch,
};

/**
 * No environment snapshot can ever serve this start, so a rebuild cannot help.
 * The start fails at the sandbox step, not the environment snapshot step, so
 * clients do not offer the environment build.
 */
class EnvironmentSnapshotUnusableError extends Error {
  constructor(
    readonly reason: EnvironmentSnapshotUnusableReason,
    readonly detail: string,
    readonly environmentId: string
  ) {
    super('Environment snapshot unusable');
    this.name = 'EnvironmentSnapshotUnusableError';
  }
}

class SandboxLaunchDeadlineError extends Error {
  constructor() {
    super('Sandbox launch timed out');
  }
}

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

/** A provider snapshot start failed; permanent reasons are not retried. */
class SnapshotStartFailureError extends Error {
  constructor(
    readonly source: 'workspace' | 'environment',
    readonly reason: SnapshotStartFailureReason,
    readonly detail: string,
    readonly environmentBlock?: EnvironmentSnapshotBlock,
    readonly diagnostic?: SnapshotLaunchFailureDiagnostic
  ) {
    super('Snapshot start failed');
    this.name = 'SnapshotStartFailureError';
  }
}

type SnapshotLaunchFailureDiagnostic = {
  failureStage:
    | 'launch_deadline'
    | 'provider_rejection'
    | 'provider_snapshot'
    | 'retry_stop'
    | 'allocation_owned';
  reason:
    | SnapshotStartFailureReason
    | 'launch_deadline'
    | 'provider_rejected'
    | 'stop_failed'
    | 'allocation_owned';
  errorName: string;
  cause: string;
  launchFailureStage?: string;
  launchErrorName?: string;
  launchCause?: string;
  source: 'environment' | 'workspace' | 'image';
  attempt: number;
  elapsedMs: number;
};

type SnapshotStartSelection =
  | { source: 'workspace'; capturedAt: number }
  | {
      source: 'environment';
      candidate: EnvironmentLaunchCandidate;
      buildId: string | null;
    };

function environmentBuildIdOfLookup(lookup: EnvironmentLookup): string | null {
  if (lookup.kind !== 'resolved') return null;
  const admission = lookup.resolution.admission;
  if (admission.status === 'admitted' || admission.status === 'active') return admission.buildId;
  return lookup.resolution.build?.buildId ?? null;
}

function workspaceSnapshotFailureDetail(
  reason: WorkspaceSnapshotFailureReason,
  capturedAt?: number
): string {
  const since =
    capturedAt === undefined
      ? 'Start fresh to discard this workspace snapshot.'
      : `Start fresh discards changes since ${new Date(capturedAt).toISOString()}.`;
  const retry = reason === 'image_unavailable' ? ' Send a message to retry.' : '';
  return `Could not restore the workspace snapshot.${retry} ${since}`;
}

function errorClassName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function materializationStage(error: unknown): PrepareFrameMaterializationStage {
  if (error instanceof PrepareFrameMaterializationError) return error.stage;
  return 'frame_materialization_failed';
}

/**
 * The Sandbox DO -> Session DO notification surface (spec §10). The V2 Session
 * DO is B4, so the production factory resolves a stub only when the test-only
 * binding exists; tests inject a fake peer instead.
 */
export type CloudAgentMcpGrant = { url: string; token: string; expiresAt: number };

export type ControlPlaneSessionPeer = HistoryPageSession & {
  changeWakeup?(
    command: CloudWakeupCommand,
    scope: {
      sandboxId: string;
      kiloSessionId: string;
      directory: string;
      capability: 'snapshot' | 'stay-awake';
    }
  ): Promise<CloudWakeupReply>;
  onRoute(update: ControlPlaneRouteNotification): Promise<void>;
  /**
   * Binds Session Sync's hosted producer lease to the connected runtime incarnation, so a
   * recreation or wrapper restart fences writes the previous wrapper already had admitted.
   */
  ensureHostedLease(input: SessionSyncIncarnation): Promise<HostedLeaseDecision>;
  /** The whole workspace stopped during preparation; settle this chat. */
  onWorkspaceStopped(payload: ControlPlaneWorkspaceStoppedPayload): Promise<void>;
  /** A wrapper restart replaced the ready attempt; makes the new attempt current first. */
  onRestartedAttempt(input: {
    lostAttemptId: string;
    view: ControlPlaneRouteView;
    stopEpoch: number;
  }): Promise<void>;
  onEvents(notification: ControlPlaneEventsNotification): Promise<void>;
  /**
   * Settles one outcome. The first argument is the merge-base outcome shape,
   * byte-for-byte; the optional second argument carries the bounded native
   * subtype and is ignored by a Session DO from the merge base.
   */
  onOutcome(
    outcome: ControlPlaneOutcome,
    diagnostic?: ControlPlaneOutcomeDiagnostic
  ): Promise<void>;
  /** False when the session no longer reads the worktree, so it is not notified again. */
  onWorktreeChangesReady(notification: WorktreeChangesReady): Promise<boolean>;
  onWorkspaceArtifactsChanged(notification: WorkspaceArtifactsChanged): Promise<void>;
  /**
   * R1: the Session DO owns the grant and mints the runtime credential proxy
   * handle. The Sandbox DO passes its own allocation fence so the Session DO
   * never calls back into this DO's queue.
   */
  issueRuntimeCredentialProxyGrant(
    fence: ControlRuntimeCredentialProxyFence,
    /** The route attempt the handle is for; the Session DO admits no attempt a Stop retired. */
    issuance?: RuntimeProxyIssuance
  ): Promise<RuntimeProxyGrantIssuance>;
  /**
   * Renews this member's own backing token without matching the caller's handle
   * against its stored grant; the Sandbox DO has already authorized the scope.
   * The member self-validates the expected scope and returns null on mismatch.
   */
  issueRuntimeProxyBackingToken(input: {
    sandboxId: string;
    directory: string;
    kiloSessionId: string;
    destination?: RuntimeTokenDestination;
    /** How this Sandbox verified the presented handle; omitting it keeps the legacy path. */
    issuer?: 'legacy' | 'uts';
  }): Promise<ScopeBackingAnswer>;
  /**
   * The member's live delegation expiry in milliseconds, or null when this
   * Session DO cannot serve the scope. Used to pick a proactive handoff issuer
   * whose delegation outlives the canonical handle; only reads durable state, it
   * does not renew or mint.
   */
  getRuntimeProxyDelegationExpiresAt(input: {
    sandboxId: string;
    directory: string;
    kiloSessionId: string;
  }): Promise<number | null>;
};

/** Spec §10: the runtime credential proxy fence returned to the Worker. */
export type ControlRuntimeCredentialProxyFence = {
  plane: 'control';
  allocationId: string;
  providerInstanceId: string;
  connectionId: string;
  connectionOrdinal?: number;
  wrapperInstanceId: string;
};

const READY_RUNTIME_RETRY_KEY = 'ready_runtime_handle_retry';
const READY_RUNTIME_RETRY_MS = 1_000;
/**
 * One chat's Session Sync lease bind on the `hello` path. It is short because the hello never
 * waits for Session Sync to become healthy: a chat that misses the window stays fenced and its
 * next upload authorization retries the bind.
 */
const SESSION_SYNC_LEASE_BIND_MS = 3_000;
/**
 * The Sandbox DO's strictly monotonic incarnation counter. Every distinct
 * `(allocationId, wrapperId)` pair takes the next sequence, so the Session DO can refuse a
 * resumed caller from an older incarnation without calling Session Sync.
 */
const SESSION_SYNC_INCARNATION_KEY = 'session_sync_incarnation';
/** The only session ids this DO accepts for a cross-DO lease bind. */
const SESSION_SYNC_SESSION_ID = /^workspace_[a-f0-9-]{36}$/;
type SessionSyncIncarnation = {
  allocationID: string;
  wrapperInstanceID: string;
  incarnationSeq: number;
};
type ReadyRuntimeRetryRoute = { sessionId: string; deadline: number };
type ReadyRuntimeRetry = {
  connectionId: string;
  at: number;
  routes?: ReadyRuntimeRetryRoute[];
};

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
/** Why an adopted handle cannot serve the caller's canonical scope view. */
export type RuntimeProxyScopeViewUnavailableReason = 'scope_mismatch' | 'missing_canonical_grant';

/** The fence plus, for an adopted handle, the current scope view or the reason it is unavailable. */
export type ControlRuntimeCredentialProxyFenceScope = ControlRuntimeCredentialProxyFence & {
  verifiedAllocationId?: string;
  scopeView?: ScopeGrantView;
  scopeViewUnavailable?: RuntimeProxyScopeViewUnavailableReason;
};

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

type LegacyCutover = {
  provider: AgentSandboxProvider;
  providerRef: string | null;
  allocationName: string | null;
  configuration: SandboxProviderConfiguration | null;
  vercelLocator: VercelProviderLocator | null;
  billing: SandboxBillingInput | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Frames from the old (protocol version 1) wrapper use `request`/`event`
 * envelopes. V2 has no backward compatibility, so the socket is closed.
 */
function isLegacyWrapperFrame(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.type === 'request' || value.type === 'response' || value.type === 'event';
}

type AllocationRow = typeof allocationTable.$inferSelect;

function stateToRow(state: AllocationState): typeof allocationTable.$inferInsert {
  return {
    id: ALLOCATION_ROW_ID,
    state: state.kind,
    allocation_id: state.allocationId,
    connection_id: state.connectionId,
    provider_ref: state.providerRef,
    wrapper_id: state.wrapperId,
    last_frame_at: state.lastFrameAt,
    last_activity_at: state.lastActivityAt,
    create_deadline_at: state.createDeadlineAt,
    first_connect_deadline_at: state.firstConnectDeadlineAt,
    create_attempt: state.createAttempt,
    create_storage_retry_until: state.createStorageRetry?.until ?? null,
    create_storage_retry_count: state.createStorageRetry?.retries ?? 0,
    create_storage_retry_paused: state.createStorageRetry?.paused ?? false,
    stop_attempt: state.stopAttempt,
    stop_pending: state.stopPending,
    stop_at: state.stopAt,
    unconfirmed_provider_ref: state.unconfirmedProviderRef,
  };
}

function rowToState(row: AllocationRow): AllocationState {
  return {
    kind: row.state,
    allocationId: row.allocation_id,
    connectionId: row.connection_id,
    providerRef: row.provider_ref,
    wrapperId: row.wrapper_id,
    lastFrameAt: row.last_frame_at,
    lastActivityAt: row.last_activity_at,
    createDeadlineAt: row.create_deadline_at,
    firstConnectDeadlineAt: row.first_connect_deadline_at,
    createAttempt: row.create_attempt,
    createStorageRetry:
      row.create_storage_retry_until === null
        ? null
        : {
            until: row.create_storage_retry_until,
            retries: row.create_storage_retry_count,
            paused: row.create_storage_retry_paused,
          },
    stopAttempt: row.stop_attempt,
    stopPending: row.stop_pending,
    stopAt: row.stop_at,
    unconfirmedProviderRef: row.unconfirmed_provider_ref,
  };
}

function remainingMs(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

/**
 * The preparation step the allocation owns until the wrapper connects. Once a
 * wrapper is bound it reports its own steps, so there is none here.
 */
function sandboxPreparationProgress(state: AllocationState): RoutePreparationProgress | undefined {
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

/** Upper bound on concurrently outstanding wrapper control requests. */
const MAX_PENDING_CONTROL_REQUESTS = 64;

/** Wrapper scan bound plus headroom, below the generic control request budget. */
const PREVIEW_SERVICES_CONTROL_TIMEOUT_MS = 6_000;

const PRE_SEND_NOT_READY_MESSAGES = new Set([WRAPPER_NOT_CONNECTED, WRAPPER_WRITE_FAILED]);

/**
 * Result of the queued half of a control request: either an early failure, or
 * the wrapper-reply promise the caller awaits outside the queue.
 */
type ControlRequestHandoff =
  | { promise: Promise<ControlPlaneControlResult> }
  | { error: ControlPlaneControlResult };

function controlRequestFailure(
  code: string,
  message: string,
  retryable: boolean
): ControlPlaneControlResult {
  return { ok: false, error: { code, message, retryable } };
}

/**
 * The wrapper result frames that answer a correlated control request. Kept as
 * one list so a new request kind cannot be registered without its reply being
 * resolvable (spec §10).
 */
const CORRELATED_RESULT_FRAME_TYPES = new Set<string>([
  'worktree.result',
  'terminal.result',
  'kilo.result',
  'preview.result',
  'sandbox.result',
]);

type CorrelatedResultFrame = Extract<
  ControlPlaneWrapperFrame,
  {
    type:
      | 'worktree.result'
      | 'terminal.result'
      | 'kilo.result'
      | 'preview.result'
      | 'sandbox.result';
  }
>;

function isCorrelatedResultFrame(frame: unknown): frame is CorrelatedResultFrame {
  if (!isRecord(frame)) return false;
  return typeof frame.type === 'string' && CORRELATED_RESULT_FRAME_TYPES.has(frame.type);
}

/** Maps one terminal request to its wrapper frame, preserving the operation. */
function terminalRequestFrame(
  requestId: string,
  input: ControlPlaneTerminalInput
): Extract<
  ControlPlaneWrapperFrame,
  { type: 'terminal.create' | 'terminal.resize' | 'terminal.close' | 'terminal.connect' }
> {
  switch (input.operation) {
    case 'create':
      return {
        type: 'terminal.create',
        requestId,
        session: input.session,
        payload: input.payload,
      };
    case 'resize':
      return {
        type: 'terminal.resize',
        requestId,
        session: input.session,
        payload: input.payload,
      };
    case 'close':
      return {
        type: 'terminal.close',
        requestId,
        session: input.session,
        payload: input.payload,
      };
    case 'connect':
      return {
        type: 'terminal.connect',
        requestId,
        session: input.session,
        payload: input.payload,
      };
  }
}

/** What a due grant renewal left behind: the route to keep using, or its end. */
type RouteRenewal =
  | { kind: 'ready'; route: RouteRecord }
  | { kind: 'released' }
  | { kind: 'failed' };

const statusUtsRechecks = new WeakMap<WebSocket, Promise<unknown>>();

function safeGitHost(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function workspaceGitUrls(spec: Pick<SandboxPrepareSpec, 'git' | 'roots'>): string[] {
  return [
    ...(spec.git === undefined ? [] : [spec.git.url]),
    ...(spec.roots ?? []).map(root => root.git.url),
  ];
}

function validateWorkspaceGitUrls(spec: Pick<SandboxPrepareSpec, 'git' | 'roots'>): void {
  if (spec.git?.token !== undefined)
    throw new Error('The preparation spec must not carry a Git token');
  for (const url of workspaceGitUrls(spec)) {
    const parsed = URL.parse(url);
    if (
      parsed === null ||
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new Error('The workspace Git URL must be a credential-free HTTP URL');
  }
}

function safeGitRepositoryUrl(persisted: string | null | undefined): string | undefined {
  return persisted == null ? undefined : parsePersistedPrepareSpec(persisted)?.git?.url;
}

function workspaceCloneCredentialsAvailable(
  spec: SandboxPrepareSpec,
  credentials: SandboxPrepareCredentials | undefined
): boolean {
  if (spec.git === undefined && spec.roots === undefined) return true;
  if (credentials === undefined || (credentials.expiresAt ?? Infinity) <= Date.now()) return false;
  const hosts = new Set(credentials.gitCredentials?.map(git => safeGitHost(git.url)));
  if (credentials.git?.token && spec.git !== undefined) hosts.add(safeGitHost(spec.git.url));
  return workspaceGitUrls(spec).every(url => hosts.has(safeGitHost(url)));
}

function parsePersistedPrepareSpec(value: string): SandboxPrepareSpec | null {
  try {
    const parsed = sandboxPrepareSpecSchema.safeParse(JSON.parse(value));
    if (!parsed.success || parsed.data.retainedAllocationId !== undefined) return null;
    validateWorkspaceGitUrls(parsed.data);
    return parsed.data;
  } catch {
    return null;
  }
}

const sandboxProcessOutputChunksSchema = z
  .object({
    chunks: z
      .array(
        z
          .object({
            seq: z.number().int().nonnegative(),
            stream: z.enum(['stdout', 'stderr']),
            data: z.string().max(96 * 1024),
          })
          .strict()
      )
      .max(1024),
  })
  .strict();

const sandboxChangesResultSchema = z
  .object({
    diff: z.string().max(2 * 1024 * 1024),
    files: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();

export class SandboxControlV2 extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    markRetryable(
      this.prototype.getSnapshotValidatorStatus,
      this.prototype.getAllocationState,
      this.prototype.getProviderRuntime,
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

  readonly sandboxId: string;
  /** Retry instants for obligations that failed and have not succeeded since. */
  private readonly alarmBackoffUntil = new Map<SandboxAlarmObligation, number>();
  private readonly db: ReturnType<typeof drizzle>;
  private readonly initialized: Promise<void>;
  private readonly workspaceArtifacts: WorkspaceArtifactIndex;
  private readonly operations: { tail: Promise<unknown> } = { tail: Promise.resolve() };
  private provider: ProviderAdapter;
  private providerPin: StoredProviderPin | null = null;
  /**
   * One queue for the AWS EC2 workspace storage this object owns. The provider
   * adapters are created per allocation and their own locks are not shared, so
   * a reserve and a teardown would otherwise interleave on the same record.
   */
  private providerStorageQueue: Promise<unknown> = Promise.resolve();
  private readonly egressIdentities = createEgressIdentityCache();
  private createInFlight = false;
  /**
   * The allocation whose provider launch has not returned yet. A wrapper may
   * connect before the launch reports how the container started; it receives
   * no preparation until then, so a requested snapshot that did not start is
   * never prepared as a fresh workspace.
   */
  private launchInFlightAllocationId: string | null = null;
  /** Restarted attempts whose Session DO announcement is still in flight, by attempt id. */
  private readonly attemptAnnouncements = new Map<string, Promise<void>>();
  private readonly worktreeChanges = createSharedWorktreeChanges({
    storage: this.ctx.storage,
    capture: input => this.worktreeCapture(input),
    onSnapshot: (context, revision) =>
      this.ctx.waitUntil(this.notifyWorktreeChangesReady(context, revision)),
  });
  /**
   * Single-flight canonical handle mints, keyed by scope and current fence. Two
   * concurrent preparers of the same scope wait on one Session DO mint so only
   * the winner issues a handle; the loser adopts the winner's string.
   */
  private readonly canonicalHandleMints = new CanonicalHandleMinter<
    ControlPlaneSessionPeer,
    ControlRuntimeCredentialProxyFence
  >(
    (peer, fence, attemptId) => this.mintRuntimeProxyGrant(peer, fence, attemptId),
    handle => this.runtimeProxyHandleClaims(handle)
  );
  /**
   * Outstanding worktree-change requests forwarded to the wrapper, keyed by
   * request id (spec §10). The wrapper answers with one result frame; the reply
   * is resolved on the socket message path, not the serial queue, so a queued
   * request can await it without blocking the queue. The socket is kept so a
   * close can fail every request it owned at once.
   */
  private readonly pendingControlRequests = new Map<
    string,
    {
      socket: WebSocket;
      resolve: (result: ControlPlaneControlResult) => void;
      timer: ReturnType<typeof setTimeout>;
      onWrapperReply?: () => void;
    }
  >();
  /** Bound on one wrapper reply; overridable in tests to exercise the timeout. */
  controlRequestTimeoutMs = CONTROL_PLANE_REQUEST_TIMEOUT_MS;
  workspaceSnapshotIdleMs = WORKSPACE_SNAPSHOT_IDLE_MS;
  private workspaceSnapshotCapturePending: AbortController | null = null;
  private readonly pendingProviderHellos = new WeakSet<WebSocket>();
  /** The current bound wrapper socket, for data frames and synchronous sends. */
  private sandboxWrapperSocket: WebSocket | null = null;
  /** Assembled read frames and bounded write windows for the workspace file API. */
  private sandboxFileTransfersInstance: SandboxFileTransfers | null = null;
  private readonly workspaceUploads = new Map<string, WebSocket>();
  /** The preparation attempt currently dispatching to the wrapper, if any. */
  private workspacePrepareFlight: {
    attempt: number;
    generation: string;
    cloneAuthorizedUntil: number;
  } | null = null;
  private workspaceStopFlight: Promise<boolean> | null = null;
  private workspaceLeaseFlight: {
    allocationId: string;
    renew: boolean;
    promise: Promise<void>;
  } | null = null;
  private workspaceDeletionFlight: Promise<'complete' | 'pending'> | null = null;
  /** Output collected for the in-flight `exec` calls, keyed by process id. */
  private readonly sandboxExecOutput = new Map<
    string,
    {
      stdout: string[];
      stderr: string[];
      bytes: number;
      truncated: boolean;
      droppedBytes: number;
      withheldBytes: number;
      outputGaps: Array<{ fromSeq: number; toSeq: number; reason: 'ring_trim' }>;
      settle: (() => void) | null;
    }
  >();
  /** Earliest retry per grant scope after a failed renewal; in memory, so eviction retries once. */
  private readonly credentialRenewalRetryAt: CredentialRenewalRetries = new Map();
  private readyRuntimeRetryFlight: string | null = null;
  private readonly workspaceHistoryReaders = new WeakMap<
    WebSocket,
    ReturnType<typeof createWorkspaceHistoryReader>
  >();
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
    this.resolveSessionPeer(ownerId, sessionId, options);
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
   * Expiry (seconds) of the newest workspace MCP credential sent to this
   * allocation, per workspace. In memory: after eviction the next delivery
   * offers one fresh credential, which the wrapper keeps only if it is newer.
   */
  private readonly sentCloudAgentMcpExpiresAt = new Map<string, number>();
  /**
   * Current organization membership for an organization-attributed grant. The
   * default reads the Worker's database through Hyperdrive; tests inject a fake
   * because the fake-provider suite has no Postgres binding.
   */
  organizationMembershipFor: OrganizationMembershipReader = workerOrganizationMembershipReader(
    this.env
  );

  private readonly notifications = createSandboxNotificationDispatcher({
    budgetMs: () => CONTROL_PLANE_TIMERS.sandbox.sessionNotifyDeadlineMs,
    send: async (sessionId, notification, deadlineAt, signal) => {
      await this.notifySession(sessionId, notification, deadlineAt, signal);
      if (notification.kind === 'workspace_stopped') {
        this.ackPendingWorkspaceStop(sessionId, notification.payload);
      }
    },
    waitUntil: work => this.ctx.waitUntil(work),
    diagnostic: loss =>
      logger.withFields({ sandboxId: this.sandboxId, ...loss }).warn('Sandbox notification loss'),
    retry: sample =>
      logger
        .withFields({
          sandboxId: this.sandboxId,
          event: 'sandbox_notification_retry',
          ...sample,
        })
        .warn('Sandbox notification retry'),
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sandboxId = ctx.id.name ?? ctx.id.toString();
    this.db = drizzle(ctx.storage, { logger: false });
    this.workspaceArtifacts = createWorkspaceArtifactIndex({
      db: this.db,
      storage: ctx.storage,
      sandboxId: this.sandboxId,
      onChanged: revision => {
        this.ctx.waitUntil(this.notifyWorkspaceArtifactsChanged(revision));
      },
    });
    this.provider = this.createProviderAdapter(this.defaultPin('cloudflare-containers'));
    this.initialized = ctx.blockConcurrencyWhile(() => this.initializeStorage());
    ctx.waitUntil(this.initialized.then(() => this.reconcileProviderLaunch()));
  }

  async [readSentryIdentity]() {
    const pin = this.providerPin;
    const billing = pin?.billing ? sentryIdentityFromBilling(pin.billing) : undefined;
    return {
      userId:
        (await readStoredOwner(this.ctx.storage).catch(() => null)) ??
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
      const state = await this.readAllocation();
      if (
        !providerSupports(this.currentProvider(), 'meteredBilling') ||
        state.providerRef !== request.allocationRef
      ) {
        logger
          .withFields({
            provider: this.currentProvider(),
            allocationRef: request.allocationRef,
            expectedAllocationRef: state.providerRef,
            state: state.kind,
          })
          .debug('Native billing stop request does not match an active allocation');
        return false;
      }
      if (state.kind === 'stopping' || state.kind === 'stopped') return true;
      await this.applyEvent({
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
    await this.enqueue(async () => {
      const state = await this.readAllocation();
      if (this.requiresSandboxV1()) {
        await this.assertV1ComputeAdmission();
        const workspace = this.requireLiveWorkspace();
        if (
          state.kind === 'stopped' &&
          (workspace.desiredState !== 'preparing' ||
            this.workspacePrepareFlight?.generation !== workspace.allocationGeneration)
        )
          throw new Error('The workspace has no active preparation');
        if (this.workspaceStopFlight !== null) throw new Error('The workspace is stopping');
      }
      if (state.kind === 'stopped') {
        const workspace = this.workspaceSpec();
        const workspaceOwned = isSandboxV1Workspace(workspace);
        const pin = this.pinFromInput(
          workspaceOwned ? this.mergeWorkspaceEnsure(input) : input,
          workspaceOwned ? safeGitRepositoryUrl(workspace?.prepareSpecJson) : undefined,
          workspaceOwned ? (this.workspaceNetworkSecretAuthority()?.grants ?? []) : []
        );
        const provider = this.createProviderAdapter(pin);
        // The native meter can reuse this admitted start when the provider creates the container.
        if (workspaceOwned && provider.admitStart !== undefined) {
          try {
            await withTimeout(
              provider.admitStart(pin.billing ?? undefined),
              5_000,
              'Container billing admission timed out'
            );
          } catch (error) {
            if (getContainerCapacityFailureReason(error) === 'container_limit_reached') {
              throw new V1Failure(
                403,
                'quota_exceeded',
                'The account holds the maximum active containers'
              );
            }
            throw new V1Failure(
              503,
              'compute_admission_unavailable',
              'Compute admission is unavailable',
              {
                retryable: true,
              }
            );
          }
        }
        await this.writeProviderPin(pin);
        this.providerPin = pin;
        this.provider = provider;
      }
      await this.applyEvent({
        type: 'ensure',
        at: Date.now(),
        allocationId: crypto.randomUUID(),
      });
    });
  }

  async initializeSnapshotValidator(input: SnapshotValidatorInput): Promise<void> {
    await this.initialized;
    const parsed = snapshotValidatorInputSchema.parse(input);
    await this.enqueue(async () => {
      const adopted = snapshotValidatorAllocation(this.sandboxId, parsed, Date.now());
      const registered = await this.ctx.storage.get<string>(SNAPSHOT_VALIDATOR_REF_KEY);
      const state = await this.readAllocation();
      if (registered !== undefined) {
        if (
          registered !== parsed.allocation.providerRef ||
          state.providerRef !== registered ||
          JSON.stringify(this.providerPin) !== JSON.stringify(adopted.pin)
        ) {
          throw new Error('Snapshot validator allocation changed');
        }
        if ((await this.ctx.storage.get(CREDENTIAL_HASH_KEY)) === parsed.credentialHash) return;
        if (this.ctx.getWebSockets().length > 0)
          throw new Error('Snapshot validator already connected');
        await this.ctx.storage.put(CREDENTIAL_HASH_KEY, parsed.credentialHash);
        return;
      }
      if (
        state.kind !== 'stopped' ||
        state.unconfirmedProviderRef !== null ||
        this.providerPin?.byoc !== undefined ||
        (await this.requireOwner()) !== null
      ) {
        throw new Error('Snapshot validator control is unavailable');
      }
      await this.ctx.storage.transaction(async () => {
        await this.writeProviderPin(adopted.pin);
        await this.writeAllocation(adopted.state);
        await this.ctx.storage.put({
          [SNAPSHOT_VALIDATOR_REF_KEY]: parsed.allocation.providerRef,
          [CREDENTIAL_HASH_KEY]: parsed.credentialHash,
        });
      });
      this.providerPin = adopted.pin;
      this.provider = this.createProviderAdapter(adopted.pin);
      await this.armAlarm(adopted.state);
    });
  }

  async getSnapshotValidatorStatus(): Promise<{ physical: string; connection: string }> {
    await this.initialized;
    if (!(await this.ctx.storage.get(SNAPSHOT_VALIDATOR_REF_KEY)))
      throw new Error('Snapshot validator is not registered');
    const state = await this.readAllocation();
    return {
      physical: state.kind === 'stopped' ? 'stopped' : 'running',
      connection: state.kind === 'connected' ? 'ready' : 'connecting',
    };
  }

  async confirmSnapshotValidatorStopped(providerRef: string): Promise<void> {
    await this.initialized;
    await this.enqueue(async () => {
      if (!/^ses-byoc-validator-[0-9a-f]{32}$/i.test(this.sandboxId))
        throw new Error('Snapshot validator identity mismatch');
      const registered = await this.ctx.storage.get<string>(SNAPSHOT_VALIDATOR_REF_KEY);
      const state = await this.readAllocation();
      if (registered === undefined && state.kind === 'stopped') return;
      if (registered !== providerRef) throw new Error('Snapshot validator allocation changed');
      await this.applyEvent({ type: 'provider-gone', at: Date.now() });
    });
  }

  /** B3/D3 reports the provider no longer has the sandbox (spec §6 "any → stopped"). */
  async reportProviderGone(): Promise<void> {
    await this.initialized;
    await this.enqueue(() => this.applyEvent({ type: 'provider-gone', at: Date.now() }));
  }

  /** Passive read for tests and B3's `status`/B10's badge. */
  async getAllocationState(): Promise<AllocationView> {
    await this.initialized;
    return {
      ...(await this.readAllocation()),
      provider: this.currentProvider(),
      configuration: this.providerPin?.configuration ?? null,
    };
  }

  /**
   * Worker-facing status RPC (spec §10, B10 badge). Projects the V2 allocation
   * state into the public snapshot; it never probes the provider or the wrapper.
   * No owner means no evidence, so the snapshot is `unknown`.
   */
  async getStatusSnapshot(
    identity: WorkspaceSnapshotIdentity | null = null
  ): Promise<SandboxStatusSnapshot> {
    await this.initialized;
    return this.enqueue(async () => {
      const owner = await this.requireOwner();
      const allocation = owner === null ? null : await this.getAllocationState();
      const parsedIdentity = workspaceSnapshotIdentitySchema.safeParse(identity);
      return {
        ...projectAllocationStatusSnapshot({
          allocation,
          observedAt: Date.now(),
          inactivityTimeoutMs: this.sandboxIdleTimeoutMs(allocation),
          runtimeIdentity: readRuntimeIdentity(
            this.ctx.storage.kv,
            allocation?.allocationId ?? null
          ),
        }),
        ...workspaceSnapshotStatus(
          this.db,
          parsedIdentity.success &&
            parsedIdentity.data.sandboxId === this.sandboxId &&
            parsedIdentity.data.userId === owner
            ? parsedIdentity.data
            : null
        ),
      };
    });
  }

  /**
   * Passive workspace billing projection (workspace status). Reads the stored
   * provider pin and the provider's read-only billing runtime status. It never
   * admits work, starts the container or opens a metered interval.
   */
  async getWorkspaceBillingProjection(): Promise<WorkspaceBillingProjection | null> {
    await this.initialized;
    return this.enqueue(async () => {
      const pin = this.providerPin;
      if (pin === null) return null;
      let projection: Awaited<ReturnType<NonNullable<ProviderAdapter['getBillingProjection']>>>;
      try {
        projection = await this.provider.getBillingProjection?.();
      } catch {
        projection = undefined;
      }
      const context = projection?.context;
      const enforcementRequested = pin.billing !== null;
      return {
        payer: context?.subject ?? pin.billing?.subject ?? null,
        actor: context?.actor ?? pin.billing?.actor ?? null,
        onBehalfOf: context?.onBehalfOf ?? pin.billing?.onBehalfOf ?? null,
        sku: projection === undefined ? null : SANDBOX_USAGE_SKUS[projection.sandboxClassName],
        blocked: projection?.blocked ?? (enforcementRequested ? null : false),
        enforcementRequested,
        intervalStartedAt: context?.startEpochMs ?? null,
        meterInstanceId: pin.billing?.sandboxId ?? null,
      };
    });
  }

  /**
   * The provider kind and allocation name the adapter is built from. Read from
   * the persisted pin, so after eviction it proves the rebuild used storage.
   */
  async getProviderRuntime(): Promise<{ provider: AgentSandboxProvider; allocationName: string }> {
    await this.initialized;
    return {
      provider: this.currentProvider(),
      allocationName: this.providerPin?.allocationName ?? this.sandboxId,
    };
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
    // that rejects `spec.git.token`/`spec.kilo` (B3 review 2, N3). The DO-only
    // selection is split off and validated separately first, because the shared
    // schema is strict and must not learn about the extra field.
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
      this.runPrepare(parsed.spec, parsed.credentials, sandboxSelection, environment, {
        ...(input.profileId === undefined ? {} : { profileId: z.uuid().parse(input.profileId) }),
        ...(stopEpoch === undefined ? {} : { stopEpoch }),
        ...(intentAt === undefined ? {} : { intentAt }),
      })
    );
  }

  async deliver(payload: ControlPlaneDeliverPayload): Promise<ControlPlaneDeliverResult> {
    await this.initialized;
    const parsed = controlPlaneDeliverPayloadSchema.parse(payload);
    return this.enqueue(() => this.runDeliver(parsed));
  }

  private workspaceSnapshotRouteEligible(route: RouteRecord): boolean {
    const result = (reason: string) => {
      logControlDiagnostic(
        'workspace_snapshot_eligibility',
        {
          sandboxId: this.sandboxId,
          workspaceId: route.credentialSource?.workspaceId,
          sessionId: route.sessionId,
          reason,
          configured: Boolean(this.env.WORKSPACE_SNAPSHOT_IDS?.trim()),
        },
        'info',
        { coalesceIdentity: `workspace_snapshot_eligibility:${this.sandboxId}:${route.sessionId}` }
      );
      return reason === 'eligible';
    };
    if (this.provider.workspaceSnapshots === undefined) return result('unsupported_provider');
    // A sandbox_v1 workspace owns its snapshot identity through its persisted
    // spec, so eligibility does not depend on a chat route's credentials.
    if (isSandboxV1Workspace(this.workspaceSpec())) return result('eligible');
    if (route.credentialSource === null) return result('missing_credentials');
    if (!workspaceSnapshotsEnabled(this.env, route.credentialSource))
      return result('not_allowlisted');
    if (sandboxIdlePolicyForOrigins([route.credentialSource.createdOnPlatform]) !== 'interactive')
      return result('non_interactive');
    if (route.credentialSource.workspaceId === undefined) return result('unregistered_workspace');
    if (
      workspaceSnapshotIdentity(this.sandboxId, route.spec.directory, route.credentialSource) ===
      null
    )
      return result('scope_mismatch');
    try {
      const kind = resolveSandboxIdClass({
        sandboxId: this.sandboxId,
        sandboxKind: this.providerPin?.sandboxKind,
      });
      return result(
        kind === 'isolated-small' || kind === 'isolated-standard' ? 'eligible' : 'unsupported_class'
      );
    } catch {
      return result('invalid_class');
    }
  }

  private wakeupEligibility(
    route: RouteRecord,
    socket: WebSocket
  ): ControlPlaneRouteSpec['cloudWakeup'] {
    const attachment = this.readAttachment(socket);
    const source = route.credentialSource;
    if (
      attachment?.cloudWakeups !== true ||
      attachment.runtimeHarness !== 'kilo2' ||
      this.currentProvider() !== 'cloudflare-containers' ||
      source?.workspaceId === undefined ||
      !isCloudWakeupEnabledForOrg(this.env, source.orgId) ||
      !isInteractiveSessionOrigin(source.createdOnPlatform) ||
      workspaceSnapshotIdentity(this.sandboxId, route.spec.directory, source) === null
    )
      return undefined;
    if (attachment.workspaceSnapshots === true && this.workspaceSnapshotRouteEligible(route))
      return 'snapshot';
    if (this.env.ENVIRONMENT === 'development' && this.env.LOCAL_CLOUD_WAKEUPS === '1')
      return 'stay-awake';
    return undefined;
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
      const state = await this.readAllocation();
      const socket = this.boundWrapperSocket(state);
      if (socket && this.readAttachment(socket)?.cloudWakeups)
        this.trySendFrame(socket, { type: 'wakeup.end', sessionId, id });
      await this.armAlarm(state);
    });
  }

  private snapshotIdleForWakeup(): number {
    return this.wakeupPolicy().read(Date.now()).earlyCapture
      ? Math.min(this.sandboxTimers().unattendedIdleMs, this.workspaceSnapshotIdleMs)
      : this.workspaceSnapshotIdleMs;
  }

  private async captureIdleWorkspaceSnapshot(): Promise<void> {
    const provider = this.provider.workspaceSnapshots;
    if (!provider?.capture || this.workspaceSnapshotCapturePending || this.workspaceStopFlight)
      return;
    const capture = new AbortController();
    this.workspaceSnapshotCapturePending = capture;
    try {
      await captureIdleWorkspaceSnapshot({
        db: this.db,
        sandboxId: this.sandboxId,
        provider,
        signal: capture.signal,
        idleMs: () => this.snapshotIdleForWakeup(),
        enqueue: operation =>
          this.enqueue(async () => {
            const result = await operation();
            await this.armAlarm(await this.readAllocation());
            return result;
          }),
        eligible: route => this.workspaceSnapshotRouteEligible(route),
        allowNoRoutes: isSandboxV1Workspace(this.workspaceSpec()),
        stored: async () => {
          if (this.wakeupPolicy().read(Date.now()).earlyCapture && !this.requiresSandboxV1()) {
            await this.applyEvent({
              type: 'stop-requested',
              at: Date.now(),
              reason: 'sandbox_stopped',
            });
          } else this.broadcastStatusSnapshots(await this.readAllocation());
        },
        read: async () => {
          const state = await this.readAllocation();
          const socket = this.boundWrapperSocket(state);
          return {
            state,
            routes: await listRoutes(this.db),
            capable:
              this.pendingControlRequests.size === 0 &&
              socket !== null &&
              this.workspaceCaptureCapable(socket),
          };
        },
      });
    } catch (error) {
      logControlDiagnostic('workspace_snapshot_capture_failed', {
        sandboxId: this.sandboxId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    } finally {
      this.workspaceSnapshotCapturePending = null;
      await this.enqueue(async () => this.armAlarm(await this.readAllocation()));
    }
  }

  private workspaceCaptureCapable(socket: WebSocket): boolean {
    return this.readAttachment(socket)?.workspaceSnapshots === true;
  }

  async abort(payload: ControlPlaneSessionRefPayload): Promise<ControlPlaneDispatchResult> {
    await this.initialized;
    const parsed = controlPlaneSessionRefPayloadSchema.parse(payload);
    return this.enqueue(() => {
      this.fenceWorkspaceSnapshot('abort', parsed.sessionId);
      return this.dispatchToWrapper({ type: 'session.abort', sessionId: parsed.sessionId });
    });
  }

  /** Retire the workspace's routes and stop the physical sandbox. */
  async cancelWorkspace(
    payload: ControlPlaneCancelWorkspacePayload
  ): Promise<ControlPlaneCancelWorkspaceResult> {
    await this.initialized;
    const parsed = controlPlaneCancelWorkspacePayloadSchema.parse(payload);
    if (this.requiresSandboxV1()) {
      const stopped = await this.stopWorkspaceSandbox();
      if (!stopped.stopRequested)
        throw new Error(stopped.error?.message ?? 'The workspace could not stop');
      const stop = await this.readWorkspaceStop();
      return { stopEpoch: stop.epoch, stopAt: stop.at };
    }
    return this.enqueue(async () => {
      const previous = await this.readWorkspaceStop();
      // A retried Stop reuses its epoch; it must not cancel newer work.
      const alreadyStopped = previous.epoch > 0 && parsed.requestedAt <= previous.at;
      const stop: WorkspaceStop = alreadyStopped
        ? previous
        : {
            epoch: previous.epoch + 1,
            at: Math.max(previous.at, parsed.requestedAt, Date.now()),
          };
      if (!alreadyStopped) await this.writeWorkspaceStop(stop);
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
        this.rememberPendingWorkspaceStop(route.sessionId, payload);
        this.notifications.retire(route.sessionId);
        await deleteRoute(this.db, this.ctx.storage.kv, route.sessionId);
        this.notifications.enqueue(route.sessionId, {
          kind: 'workspace_stopped',
          payload,
        });
      }
      this.fenceWorkspaceSnapshot('abort');
      const remaining = await listRoutes(this.db);
      if (remaining.some(route => route.state === 'preparing' || route.state === 'ready')) {
        // A newer chat already started new work on this sandbox; do not stop it.
        await this.armAlarm(await this.readAllocation());
        return { stopEpoch: stop.epoch, stopAt: stop.at };
      }
      if (alreadyStopped && routes.length === 0) return { stopEpoch: stop.epoch, stopAt: stop.at };
      // Rebuild the Vercel policy before entering stopping; refresh is a no-op once stopping.
      const policyApplied = await this.refreshVercelNetworkPolicy();
      await this.applyEvent({
        type: 'stop-requested',
        at: Date.now(),
        reason: policyApplied ? 'preparation_cancelled' : this.refusedPolicyStopReason(),
      });
      return { stopEpoch: stop.epoch, stopAt: stop.at };
    });
  }

  private async readWorkspaceStop(): Promise<WorkspaceStop> {
    const stored = await this.ctx.storage.get<unknown>(WORKSPACE_STOP_KEY);
    const parsed = workspaceStopSchema.safeParse(stored);
    return parsed.success ? parsed.data : { epoch: 0, at: 0 };
  }

  private async writeWorkspaceStop(stop: WorkspaceStop): Promise<void> {
    await this.ctx.storage.put(WORKSPACE_STOP_KEY, stop);
  }

  private pendingWorkspaceStopKey(sessionId: string): string {
    return `${PENDING_WORKSPACE_STOP_PREFIX}${sessionId}`;
  }

  private workspaceStopRetryMs(): number {
    return Math.max(1, this.sandboxTimers().sessionNotifyDeadlineMs);
  }

  private rememberPendingWorkspaceStop(
    sessionId: string,
    payload: ControlPlaneWorkspaceStoppedPayload
  ): void {
    this.ctx.storage.kv.put(this.pendingWorkspaceStopKey(sessionId), {
      payload,
      dueAt: Date.now() + this.workspaceStopRetryMs(),
    } satisfies PendingWorkspaceStopRecord);
  }

  private ackPendingWorkspaceStop(
    sessionId: string,
    payload: ControlPlaneWorkspaceStoppedPayload
  ): void {
    const key = this.pendingWorkspaceStopKey(sessionId);
    const stored = pendingWorkspaceStopRecordSchema.safeParse(
      this.ctx.storage.kv.get<unknown>(key)
    );
    if (!stored.success) return;
    if (
      stored.data.payload.stopEpoch !== payload.stopEpoch ||
      stored.data.payload.attemptId !== payload.attemptId
    ) {
      return;
    }
    this.ctx.storage.kv.delete(key);
  }

  private pendingWorkspaceStops(): Array<{
    key: string;
    sessionId: string;
    record: PendingWorkspaceStopRecord;
  }> {
    const entries: Array<{ key: string; sessionId: string; record: PendingWorkspaceStopRecord }> =
      [];
    const invalidKeys: string[] = [];
    for (const [key, value] of this.ctx.storage.kv.list<unknown>({
      prefix: PENDING_WORKSPACE_STOP_PREFIX,
    })) {
      const stored = pendingWorkspaceStopRecordSchema.safeParse(value);
      if (!stored.success) {
        invalidKeys.push(key);
        continue;
      }
      entries.push({
        key,
        sessionId: key.slice(PENDING_WORKSPACE_STOP_PREFIX.length),
        record: stored.data,
      });
    }
    for (const key of invalidKeys) this.ctx.storage.kv.delete(key);
    return entries;
  }

  private redispatchPendingWorkspaceStops(now = Date.now()): void {
    for (const entry of this.pendingWorkspaceStops()) {
      if (entry.record.dueAt > now) continue;
      this.notifications.enqueue(entry.sessionId, {
        kind: 'workspace_stopped',
        payload: entry.record.payload,
      });
      this.ctx.storage.kv.put(entry.key, {
        payload: entry.record.payload,
        dueAt: now + this.workspaceStopRetryMs(),
      } satisfies PendingWorkspaceStopRecord);
    }
  }

  private earliestPendingWorkspaceStopAt(): number | null {
    let earliest: number | null = null;
    for (const entry of this.pendingWorkspaceStops()) {
      if (earliest === null || entry.record.dueAt < earliest) earliest = entry.record.dueAt;
    }
    return earliest;
  }

  async answer(payload: ControlPlaneAnswerPayload): Promise<ControlPlaneDispatchResult> {
    await this.initialized;
    const parsed = controlPlaneAnswerPayloadSchema.parse(payload);
    return this.enqueue(() =>
      this.dispatchToWrapper({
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
      await this.retireRoute(parsed.sessionId);
      if (parsed.reason !== 'standalone_session_deleted') {
        // The deleted session may have been the last interactive route of a
        // workspace whose disk is already retained. Scheduling is cleanup: a
        // provider read failure must not fail a release whose route is gone.
        const state = await this.readAllocation();
        await this.scheduleRetainedWorkspaceRelease(state).catch(error => {
          logControlDiagnostic(
            'retained_workspace_release_schedule_failed',
            {
              sandboxId: this.sandboxId,
              errorName: error instanceof Error ? error.name : 'unknown',
            },
            'warn'
          );
        });
        await this.armAlarm(state);
        return;
      }
      deleteNetworkSecretSnapshot(this.db, parsed.sessionId);
      const sandboxClass = classifySandboxId(this.sandboxId);
      if (sandboxClass === 'shared' || sandboxClass === 'legacy-shared') return;
      if ((await listRoutes(this.db)).length !== 0) return;
      await this.scheduleRetainedWorkspaceDeletion(await this.readAllocation());
      await this.applyEvent({ type: 'stop-requested', at: Date.now(), reason: 'sandbox_stopped' });
      await this.clearWorkspaceArtifactsForDeletion();
    });
  }

  /**
   * Retires one session's route inside the serial queue: its grant rows, the
   * alias policy it owned, its notification state and its wrapper path go, the
   * wrapper receives `session.release`, and the alarm is re-armed. `release` and
   * a proven organization revocation both run this.
   */
  private async retireRoute(sessionId: string): Promise<void> {
    this.notifications.retire(sessionId);
    await this.ctx.storage.delete(`${COMMAND_FAILURE_NOTE_KEY_PREFIX}${sessionId}`);
    this.fenceWorkspaceSnapshot('release', sessionId);
    const released = await readRoute(this.db, sessionId);
    if (released === null) {
      // The session holds no route here (never registered, or already
      // released), so it owns no alias, no path rules and no wrapper path on
      // this sandbox. A policy rebuild would re-apply the live rules that other
      // sessions' routes share, and a transient provider failure there would
      // stop the sandbox over a release this session does not own.
      await this.armAlarm(await this.readAllocation());
      return;
    }
    // A shared canonical handle survives on the other members, so removing
    // this route's path rules is not worth a policy rebuild: a transient
    // provider failure there would stop the sandbox and kill the survivor. The
    // facade already denies the released root. Last-member release, a real
    // alias retirement and wrapper replacement still rebuild fail-closed.
    const sharedHandleSurvives = sharedCanonicalHandleSurvivesRelease(released.grant, sessionId);
    await deleteRoute(this.db, this.ctx.storage.kv, sessionId);
    if (released.state === 'preparing') {
      await notifyWorkspacePreparationSettled(this.routeContext(await this.readAllocation()));
    }
    if (!sharedHandleSurvives) {
      // Rebuild the policy inside the queue; if it cannot apply, stop the
      // sandbox as a platform failure so the alias is not left injected.
      await this.applyVercelNetworkPolicyOrStop();
    }
    const state = await this.readAllocation();
    await this.armAlarm(state);
    const socket = this.boundWrapperSocket(state);
    if (socket !== null) {
      this.trySendFrame(socket, { type: 'session.release', sessionId });
    }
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
      this.fenceWorkspaceSnapshot('user_removed', parsed.sessionId);
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (disk !== undefined)
        writeWorkspaceSnapshotAllocation(this.db, discardedWorkspaceDisk(disk));
      const state = await this.readAllocation();
      await this.scheduleRetainedWorkspaceDeletion(state);
      // The sandbox that failed the restore must not be adopted by the next
      // start; Start fresh promises a new sandbox.
      if (recovery.recovery.allocationId === state.allocationId) {
        await this.applyEvent({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'workspace_setup_failed',
        });
        return { success: true };
      }
      await this.armAlarm(state);
      return { success: true };
    });
  }

  private retainedWorkspaceDeletion() {
    return retainedWorkspaceDeletionSchema
      .optional()
      .parse(this.ctx.storage.kv.get(RETAINED_WORKSPACE_DELETION_KEY));
  }

  private retainedWorkspaceRelease() {
    return retainedWorkspaceReleaseSchema
      .optional()
      .parse(this.ctx.storage.kv.get(RETAINED_WORKSPACE_RELEASE_KEY));
  }

  /**
   * Schedules an immediate deletion of the retained disk. Start fresh and a
   * deleted workspace own this path: they discard the disk without a grace
   * period, and a create must not reuse it while the deletion runs.
   */
  private async scheduleRetainedWorkspaceDeletion(state: AllocationState) {
    if (this.retainedWorkspaceDeletion()) return;
    const disk = await this.provider.retainedWorkspace?.target();
    if (!disk) return;
    // The immediate deletion wins over a scheduled release for the same disk.
    this.ctx.storage.kv.delete(RETAINED_WORKSPACE_RELEASE_KEY);
    this.ctx.storage.kv.put(RETAINED_WORKSPACE_DELETION_KEY, {
      generation: disk.generation,
      allocationId: state.allocationId,
      retryAt: Date.now(),
    } satisfies RetainedWorkspaceDeletion);
  }

  /** Why the retained disk must stay now, or undefined when it may be released. */
  private async retainedWorkspaceReleaseBlocker(state: AllocationState) {
    return retainedWorkspaceReleaseBlocker({
      allocationKind: state.kind,
      unconfirmedStop: state.unconfirmedProviderRef !== null,
      workspace: this.workspaceSpec(),
      routes: await listRoutes(this.db),
      disk: readWorkspaceSnapshotAllocation(this.db),
    });
  }

  /**
   * Schedules the unattended release after the grace period. This is the only
   * place that creates one: every caller reads the same policy, so a stale
   * route cannot schedule it and a warm workspace cannot cancel another.
   */
  private async scheduleRetainedWorkspaceRelease(state: AllocationState) {
    const provider = this.provider.retainedWorkspace;
    if (provider === undefined) return;
    if (this.retainedWorkspaceDeletion() !== undefined) return;
    if (this.retainedWorkspaceRelease() !== undefined) return;
    if ((await this.retainedWorkspaceReleaseBlocker(state)) !== undefined) return;
    const disk = await provider.target();
    // A first release only targets a disk the provider holds for a resume. A
    // reserved or live disk belongs to an allocation that is still starting.
    if (!disk?.retained) return;
    const now = Date.now();
    const graceMs = retainedWorkspaceReleaseMs(this.env);
    this.ctx.storage.kv.put(RETAINED_WORKSPACE_RELEASE_KEY, {
      generation: disk.generation,
      allocationId: disk.allocationId,
      scheduledAt: now,
      dueAt: now + graceMs,
      retryAt: now + graceMs,
    } satisfies RetainedWorkspaceRelease);
    logControlDiagnostic('retained_workspace_release_scheduled', {
      sandboxId: this.sandboxId,
      graceMs,
      diskSizeGiB: provider.diskSizeGiB,
    });
  }

  /**
   * Drops a release that has not started, because the workspace is in use
   * again or the policy blocker returned. A started release is not cancellable.
   */
  private async cancelRetainedWorkspaceRelease(reason: string): Promise<boolean> {
    const release = this.retainedWorkspaceRelease();
    if (release === undefined || release.startedAt !== undefined) return false;
    this.ctx.storage.kv.delete(RETAINED_WORKSPACE_RELEASE_KEY);
    logControlDiagnostic('retained_workspace_release_cancelled', {
      sandboxId: this.sandboxId,
      reason,
      idleMs: Math.max(0, Date.now() - release.scheduledAt),
      diskSizeGiB: this.provider.retainedWorkspace?.diskSizeGiB,
    });
    await this.armAlarm(await this.readAllocation());
    return true;
  }

  private async reconcileRetainedWorkspaceDeletion() {
    const deletion = this.retainedWorkspaceDeletion();
    if (!deletion || deletion.retryAt > Date.now()) return;
    const provider = this.provider.retainedWorkspace;
    if (!provider) throw new Error('Retained workspace provider is unavailable');
    this.ctx.storage.kv.put(RETAINED_WORKSPACE_DELETION_KEY, {
      ...deletion,
      retryAt: Date.now() + RETAINED_WORKSPACE_RELEASE_RETRY_BASE_MS,
    } satisfies RetainedWorkspaceDeletion);
    if ((await provider.destroy({ generation: deletion.generation })) !== 'terminal') return;
    await this.enqueue(async () => {
      if (this.retainedWorkspaceDeletion()?.generation !== deletion.generation) return;
      this.ctx.storage.kv.delete(RETAINED_WORKSPACE_DELETION_KEY);
      const current = await this.readAllocation();
      if (current.kind !== 'stopped' && current.allocationId === deletion.allocationId) {
        await this.applyEvent({ type: 'provider-gone', at: Date.now() });
      }
    });
  }

  /**
   * One attempt of the unattended release. The policy is re-read and the
   * attempt persisted inside the serial queue, so a create that cancels the
   * timer and a destroy that starts can never both win. Once an attempt starts,
   * the record is committed: a wake cannot cancel it, and only the provider's
   * own teardown or an explicit deletion ends it. Every attempt, including a
   * continuation after a restart, advances the backoff.
   */
  private async reconcileRetainedWorkspaceRelease() {
    const release = this.retainedWorkspaceRelease();
    if (!release || release.retryAt > Date.now()) return;
    const provider = this.provider.retainedWorkspace;
    if (!provider) throw new Error('Retained workspace provider is unavailable');
    const claim = await this.enqueue(async () => {
      const current = this.retainedWorkspaceRelease();
      // The record must still be the one read outside. A replacement for another
      // allocation is a different release, not this attempt.
      if (
        current?.generation !== release.generation ||
        current.allocationId !== release.allocationId
      )
        return 'lost';
      // A concurrent pass may have claimed this attempt after the outer read.
      if (current.retryAt > Date.now()) return 'not_due';
      const attempts = (current.attempts ?? 0) + 1;
      // Persist the backoff before any provider read. A throw then leaves a
      // future retryAt, so the alarm never re-arms at the past deadline.
      const paced = {
        ...current,
        attempts,
        retryAt:
          Date.now() +
          Math.min(
            RETAINED_WORKSPACE_RELEASE_RETRY_BASE_MS * 2 ** (attempts - 1),
            RETAINED_WORKSPACE_RELEASE_RETRY_MAX_MS
          ),
      } satisfies RetainedWorkspaceRelease;
      this.ctx.storage.kv.put(RETAINED_WORKSPACE_RELEASE_KEY, paced);
      if (current.startedAt === undefined) {
        const blocker = await this.retainedWorkspaceReleaseBlocker(await this.readAllocation());
        if (blocker !== undefined) {
          this.ctx.storage.kv.delete(RETAINED_WORKSPACE_RELEASE_KEY);
          logControlDiagnostic('retained_workspace_release_cancelled', {
            sandboxId: this.sandboxId,
            reason: blocker,
            idleMs: Math.max(0, Date.now() - current.scheduledAt),
            diskSizeGiB: provider.diskSizeGiB,
          });
          return 'cancelled';
        }
        // A first release needs the disk the provider still holds for a resume
        // under the allocation that retained it. A newer allocation keeps it,
        // and a disk already under another teardown is not ours to take.
        const disk = await provider.target();
        if (
          !disk?.retained ||
          disk.generation !== current.generation ||
          disk.allocationId !== current.allocationId
        ) {
          this.ctx.storage.kv.delete(RETAINED_WORKSPACE_RELEASE_KEY);
          logControlDiagnostic('retained_workspace_release_cancelled', {
            sandboxId: this.sandboxId,
            reason:
              disk === undefined
                ? 'disk_gone'
                : disk.retained
                  ? 'allocation_changed'
                  : 'disk_not_retained',
            idleMs: Math.max(0, Date.now() - current.scheduledAt),
            diskSizeGiB: provider.diskSizeGiB,
          });
          return 'cancelled';
        }
      }
      // A started release does not re-read the target: the provider's teardown
      // fence decides, so a record can never be cancelled after it committed.
      const claimed = {
        ...paced,
        startedAt: current.startedAt ?? Date.now(),
      } satisfies RetainedWorkspaceRelease;
      this.ctx.storage.kv.put(RETAINED_WORKSPACE_RELEASE_KEY, claimed);
      return { claimed };
    });
    if (claim === 'lost' || claim === 'not_due' || claim === 'cancelled') return;
    const claimed = claim.claimed;
    try {
      const destroyed = await provider.destroy({
        generation: claimed.generation,
        allocationId: claimed.allocationId,
      });
      if (destroyed === 'terminal') {
        await this.enqueue(() => this.finishRetainedWorkspaceRelease(claimed));
        return;
      }
    } catch (error) {
      logControlDiagnostic(
        'retained_workspace_release_failed',
        {
          sandboxId: this.sandboxId,
          idleMs: Math.max(0, Date.now() - claimed.scheduledAt),
          diskSizeGiB: provider.diskSizeGiB,
          errorName: error instanceof Error ? error.name : 'unknown',
        },
        'error'
      );
      return;
    }
    if (claimed.attempts === 1) {
      // A retryable attempt is normal progress; report only the first one.
      logControlDiagnostic(
        'retained_workspace_release_failed',
        {
          sandboxId: this.sandboxId,
          idleMs: Math.max(0, Date.now() - claimed.scheduledAt),
          diskSizeGiB: provider.diskSizeGiB,
          reason: 'retryable',
        },
        'warn'
      );
    }
  }

  /** Removes the release once its disk is gone, and reports the outcome. */
  private async finishRetainedWorkspaceRelease(release: RetainedWorkspaceRelease) {
    const record = this.retainedWorkspaceRelease();
    if (record?.generation !== release.generation || record.allocationId !== release.allocationId)
      return;
    this.ctx.storage.kv.delete(RETAINED_WORKSPACE_RELEASE_KEY);
    logControlDiagnostic('retained_workspace_release_succeeded', {
      sandboxId: this.sandboxId,
      idleMs: Math.max(0, Date.now() - record.scheduledAt),
      attempts: record.attempts ?? 1,
      diskSizeGiB: this.provider.retainedWorkspace?.diskSizeGiB,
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
      const state = await this.readAllocation();
      const route = await readRoute(this.db, parsed.sessionId);
      const routes = await listRoutes(this.db);
      const stop = await this.readWorkspaceStop();
      return {
        sessionId: parsed.sessionId,
        view: await this.withContainer(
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
   * The wrapper identity bound to the connected allocation (B10 terminals).
   * Null while no wrapper is connected, so the Session DO never stamps a record
   * with a stale identity.
   */
  async getWrapperId(): Promise<string | null> {
    await this.initialized;
    return this.enqueue(async () => {
      const state = await this.readAllocation();
      return state.kind === 'connected' ? state.wrapperId : null;
    });
  }

  /**
   * Worker -> Sandbox DO (spec §6 "Billing, credentials and deletion"). Port of
   * the legacy DO cleanup: when the provider stop or the shared runtime is
   * confirmed, the worktree's routes are removed; otherwise it throws
   * `WorktreeDeletionIncompleteError`, which the Worker reports as an
   * incomplete, retryable result. Exclusivity is V2-native: the sandbox is
   * destroyed only when the deleted worktree owns the last route.
   *
   * The bounded provider call runs between two serial-queue phases, so a slow
   * provider cannot stall a sibling's hello/events/status (like worktreeCapture).
   */
  async deleteWorktreeResources(
    input: ControlPlaneWorktreeDeletionInput
  ): Promise<{ deleted: true; sessionIds: string[] }> {
    await this.initialized;
    const parsed = controlPlaneWorktreeDeletionInputSchema.parse(input);
    if (parsed.location.sandboxId !== this.sandboxId) {
      throw new Error('Worktree deletion location does not match this sandbox');
    }

    // Phase 1 (serial queue): owner admission, route/state reads, journal
    // decision. No provider call here.
    const handoff = await this.enqueue(async () => {
      await this.initializeOwner(parsed.kiloUserId);
      // Prove the stored binding before any snapshot, secret or compute
      // cleanup. `routes.length === 0` alone cannot show which workspace a
      // zero-chat sandbox serves.
      const workspace = this.workspaceSpec();
      if (workspace !== null && workspace.workspaceId !== parsed.worktreeId) {
        logControlDiagnostic(
          'worktree_deletion_refused',
          {
            sandboxId: this.sandboxId,
            workspaceId: parsed.worktreeId,
            storedWorkspaceId: workspace.workspaceId,
            reason: 'workspace_binding_mismatch',
          },
          'warn'
        );
        throw new Error('Sandbox workspace binding does not match the deleted worktree');
      }
      const routes = await listRoutes(this.db);
      if (deleteWorkspaceSnapshot(this.db, parsed.worktreeId, 'workspace_deleted'))
        this.broadcastStatusSnapshots(await this.readAllocation());
      deleteNetworkSecretSnapshot(this.db, parsed.worktreeId);
      this.fenceWorkspaceSnapshot('workspace_deleted');
      const target =
        workspace?.desiredState === 'deleted' && isSandboxV1Workspace(workspace)
          ? routes
          : worktreeOwnedRoutes(routes, parsed);
      const state = await this.readAllocation();
      const exclusive =
        routes.length === target.length &&
        (workspace === null || workspace.workspaceId === parsed.worktreeId);
      const retainedWorkspace = exclusive ? this.provider.retainedWorkspace : undefined;
      const plan = await beginWorktreeDeletion({
        request: parsed,
        exclusive,
        storage: this.ctx.storage,
        allocation: state,
        hasConnection: this.boundWrapperSocket(state) !== null,
        ...(retainedWorkspace
          ? { retainedGeneration: (await retainedWorkspace.target())?.generation ?? null }
          : {}),
      });
      // A create still waiting on preflight may reserve a generation after we
      // read its identity. Fence launch while we still own the allocation queue.
      if (retainedWorkspace && state.kind === 'creating' && plan.action !== 'replay') {
        await this.applyEvent({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        });
      }
      await this.armAlarm(await this.readAllocation());
      return {
        // The checkout directory comes from the request, not the routes, so a
        // connected shared sandbox with no route for this worktree still cleans
        // up (legacy `getWorktreeWorkspacePath` parity).
        directory: getWorktreeWorkspacePath(
          parsed.organizationId ?? null,
          parsed.kiloUserId,
          parsed.worktreeId
        ),
        plan,
        targetSessionIds: target.map(route => route.sessionId),
      };
    });

    if (handoff.plan.action === 'replay') {
      if (handoff.plan.exclusive) {
        await this.enqueue(() => this.clearWorkspaceArtifactsForDeletion());
      }
      return { deleted: true, sessionIds: handoff.plan.journal.sessionIds };
    }

    if (handoff.plan.action === 'shared') {
      // Phase 2 (off-queue): clean up the shared checkout through the wrapper
      // (R2). The bounded request awaits run outside the serial queue, exactly
      // like worktree captures.
      const cleanup = await this.runSharedWorktreeCleanup(
        parsed.worktreeId,
        handoff.directory,
        handoff.plan
      );
      // Phase 3 (serial queue): apply the confirmed result.
      return this.enqueue(async () => {
        if (!cleanup.ok) {
          throw new WorktreeDeletionIncompleteError('Shared worktree cleanup is not confirmed');
        }
        await this.revokeWorktreeRoutes(handoff.targetSessionIds);
        this.worktreeChanges.purge(parsed.worktreeId);
        if (handoff.plan.exclusive) await this.clearWorkspaceArtifactsForDeletion();
        const journal = await finishWorktreeDeletion(
          this.ctx.storage,
          parsed.worktreeId,
          handoff.plan,
          cleanup.sessionIds
        );
        return { deleted: true, sessionIds: journal.sessionIds };
      });
    }

    // Phase 2 (off-queue): the bounded provider stop or observation.
    const confirmed = await this.confirmWorktreeRemoval(handoff.plan);

    // Phase 3 (serial queue): apply the confirmed result.
    return this.enqueue(async () => {
      if (!confirmed) {
        throw new WorktreeDeletionIncompleteError(
          handoff.plan.action === 'destroy'
            ? 'Worktree provider deletion is unconfirmed'
            : handoff.plan.action === 'stop'
              ? 'Worktree provider stop is unconfirmed'
              : 'Shared worktree runtime must reconnect before cleanup'
        );
      }
      // Revoke the worktree's routes/grants even for a confirmed stop, so a
      // failed route cannot keep the sandbox looking shared forever.
      await this.revokeWorktreeRoutes(handoff.targetSessionIds);
      this.worktreeChanges.purge(parsed.worktreeId);
      if (handoff.plan.exclusive) await this.clearWorkspaceArtifactsForDeletion();
      if (handoff.plan.action === 'stop' || handoff.plan.action === 'destroy') {
        // Fence by allocation identity: a sibling prepare may have created a new
        // allocation while the provider stop ran off-queue.
        const current = await this.readAllocation();
        if (current.allocationId === handoff.plan.allocationId) {
          await this.applyEvent({ type: 'provider-gone', at: Date.now() });
        }
      }
      const journal = await finishWorktreeDeletion(
        this.ctx.storage,
        parsed.worktreeId,
        handoff.plan
      );
      return { deleted: true, sessionIds: journal.sessionIds };
    });
  }

  /**
   * R2 shared checkout cleanup: ask the wrapper to prepare the deletion manifest
   * and then delete it. Mirrors the legacy `shared_wrapper` path: discovery first
   * so the wrapper's `deleteWorktree` manifest does not grow, then delete, then
   * require the wrapper to confirm every discovered session. A failed or
   * unconfirmed step reports incomplete, so the caller retries.
   */
  private async runSharedWorktreeCleanup(
    worktreeId: string,
    directory: string,
    plan: WorktreeDeletionPlan
  ): Promise<{ ok: true; sessionIds: string[] } | { ok: false }> {
    try {
      const discovery = await this.forwardWorktreeDeletion(
        worktreeId,
        directory,
        plan.journal.sessionIds,
        'prepareDeletion'
      );
      if (discovery === null) return { ok: false };
      const prepared = worktreePrepareDeletionResultSchema.safeParse(discovery);
      if (!prepared.success) return { ok: false };
      const manifest = [...new Set([...plan.journal.sessionIds, ...prepared.data.sessionIds])];
      // Persist the discovered manifest before the delete so a delete that
      // removes a child and then fails does not lose that child on retry
      // (legacy `sandbox-control/worktree-deletion.ts` parity).
      await this.enqueue(() =>
        persistWorktreeDeletionManifest(this.ctx.storage, worktreeId, plan.journal, manifest)
      );
      const deleted = await this.forwardWorktreeDeletion(worktreeId, directory, manifest, 'delete');
      if (deleted === null) return { ok: false };
      const confirmed = worktreeDeleteResultSchema.safeParse(deleted);
      if (!confirmed.success) return { ok: false };
      if (manifest.some(sessionId => !confirmed.data.sessionIds.includes(sessionId))) {
        return { ok: false };
      }
      return { ok: true, sessionIds: [...new Set([...manifest, ...confirmed.data.sessionIds])] };
    } catch {
      // Any unexpected failure is still an unconfirmed cleanup (spec §6).
      return { ok: false };
    }
  }

  /**
   * One wrapper worktree-deletion request. Returns null on any failure
   * (`not_ready`, a closed socket, a timeout or a rejected frame) so the caller
   * reports incomplete instead of trusting an unconfirmed cleanup. Uses the
   * legacy attach bound: `deleteWorktree` waits on in-flight directory
   * operations, Kilo calls, retirement and `fs.rm -rf`.
   */
  private async forwardWorktreeDeletion(
    worktreeId: string,
    directory: string,
    sessionIds: readonly string[],
    operation: 'prepareDeletion' | 'delete'
  ): Promise<unknown> {
    const payload = controlPlaneWorktreeDeletionPayloadSchema.parse({
      worktreeId,
      directory,
      sessionIds: [...sessionIds],
    });
    const requestId = crypto.randomUUID();
    const frame: ControlPlaneWrapperFrame =
      operation === 'prepareDeletion'
        ? { type: 'worktree.prepareDeletion', requestId, payload }
        : { type: 'worktree.delete', requestId, payload };
    const handoff = await this.enqueue(() =>
      this.beginWrapperControlRequest(frame, SANDBOX_CONTROL_ATTACH_TIMEOUT_MS)
    );
    const result = 'error' in handoff ? handoff.error : await handoff.promise;
    return result.ok ? result.result : null;
  }

  /** Deletion phase 2: the bounded provider call, outside the serial queue. */
  private async confirmWorktreeRemoval(plan: WorktreeDeletionPlan): Promise<boolean> {
    if (plan.action === 'complete') return true;
    if (plan.action === 'destroy') {
      const generation = plan.journal.retainedGeneration;
      const provider = this.provider.retainedWorkspace;
      if (!generation || !provider) return false;
      return await withTimeout(
        provider.destroy({ generation }),
        this.sandboxTimers().providerStopAttemptMs,
        'Worktree provider deletion timed out'
      ).then(
        result => result === 'terminal',
        () => false
      );
    }
    if (plan.action === 'stop') {
      return this.stopProviderConfirmed(plan.providerRef, plan.allocationId);
    }
    return (await this.observeWorktreeRuntime(plan.providerRef)).status === 'terminal';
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
      this.notifications.enqueue(sessionId, {
        kind: 'worktree_changes',
        payload: { worktreeId, revision },
      });
    }
  }

  private async notifyWorkspaceArtifactsChanged(revision: number): Promise<void> {
    for (const route of await listRoutes(this.db)) {
      this.notifications.enqueue(route.sessionId, {
        kind: 'workspace_artifacts',
        payload: { revision },
      });
    }
  }

  private subscribeToWorktreeChanges(context: WorktreeChangesContext): void {
    const { worktreeId, session } = context;
    if (
      !worktreeId ||
      this.ctx.storage.kv.get(`${WORKTREE_DELETION_PREFIX}${worktreeId}`) !== undefined
    ) {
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
    return this.enqueue(async () => {
      const parsed = workspaceArtifactIdentitySchema.safeParse(identity);
      if (!parsed.success) return { status: 'stale' };
      const state = await this.readAllocation();
      const fence = this.workspaceArtifactFence(state, parsed.data);
      if (fence !== 'ok') return { status: fence };
      const result = this.workspaceArtifacts.reserve(input);
      if (result.status === 'ok') await this.scheduleWorkspaceArtifactOrphanSweep();
      return result;
    });
  }

  async releaseWorkspaceArtifactReservation(identity: unknown, objectKey: string): Promise<void> {
    await this.initialized;
    return this.enqueue(async () => {
      const parsed = workspaceArtifactIdentitySchema.safeParse(identity);
      if (!parsed.success) return;
      const state = await this.readAllocation();
      if (this.workspaceArtifactFence(state, parsed.data) !== 'ok') return;
      this.workspaceArtifacts.release(objectKey);
    });
  }

  async commitWorkspaceArtifact(
    identity: unknown,
    input: WorkspaceArtifactCommitInput
  ): Promise<CommitWorkspaceArtifactResult> {
    await this.initialized;
    return this.enqueue(async () => {
      const parsed = workspaceArtifactIdentitySchema.safeParse(identity);
      if (!parsed.success) return { status: 'stale' };
      const state = await this.readAllocation();
      const fence = this.workspaceArtifactFence(state, parsed.data);
      if (fence !== 'ok') return { status: fence };
      const result = this.workspaceArtifacts.commit(input);
      await this.scheduleWorkspaceArtifactOrphanSweepIfNeeded();
      return result;
    });
  }

  async deleteWorkspaceArtifact(
    identity: unknown,
    input: WorkspaceArtifactDeleteInput
  ): Promise<DeleteWorkspaceArtifactResult> {
    await this.initialized;
    return this.enqueue(async () => {
      const parsed = workspaceArtifactIdentitySchema.safeParse(identity);
      if (!parsed.success) return { status: 'stale' };
      const state = await this.readAllocation();
      const fence = this.workspaceArtifactFence(state, parsed.data);
      if (fence !== 'ok') return { status: fence };
      const result = this.workspaceArtifacts.deleteForUser(input);
      await this.scheduleWorkspaceArtifactOrphanSweepIfNeeded();
      return result;
    });
  }

  async deleteWorkspaceArtifactForUser(
    input: WorkspaceArtifactDeleteInput
  ): Promise<DeleteWorkspaceArtifactForUserResult> {
    await this.initialized;
    return this.enqueue(async () => {
      const result = this.workspaceArtifacts.deleteForUser(input);
      await this.scheduleWorkspaceArtifactOrphanSweepIfNeeded();
      return result;
    });
  }

  async listWorkspaceArtifacts(): Promise<WorkspaceArtifactList> {
    await this.initialized;
    return this.enqueue(async () => this.workspaceArtifacts.list());
  }

  async getWorkspaceArtifact(relativePath: string): Promise<WorkspaceArtifactEntryLookup | null> {
    await this.initialized;
    return this.enqueue(async () => this.workspaceArtifacts.get(relativePath));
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
    const workspace = this.workspaceSpec();
    const environmentId = workspace?.spec.environmentId ?? null;
    const parameters = new Set<string>();
    for (const row of this.db
      .select({ secrets: networkSecretSnapshots.secrets })
      .from(networkSecretSnapshots)
      .all()) {
      try {
        for (const grant of networkSecretGrantsSchema.parse(JSON.parse(row.secrets))) {
          if ('aws' in grant) parameters.add(grant.aws.parameter);
        }
      } catch {
        // A malformed snapshot cannot name a parameter; it keeps no value resolvable.
      }
    }
    return { environmentId, parameters: [...parameters] };
  }

  /**
   * Session DO -> Sandbox DO (spec §10). Forwards one worktree-change request
   * to the wrapper and returns its result.
   */
  async worktreeCapture(
    input: ControlPlaneWorktreeCaptureInput
  ): Promise<ControlPlaneControlResult> {
    await this.initialized;
    const parsed = controlPlaneWorktreeCaptureInputSchema.parse(input);
    // Only the bound socket, the pending entry and the write happen under the
    // serial queue. The wrapper's reply is awaited OUTSIDE it, so a capture
    // cannot stall `session.events`/`outcome`/`deliver`/the alarm for 30 s
    // (spec §10: RPCs return at once).
    const handoff = await this.enqueue(async () => this.beginWorktreeCapture(parsed));
    return 'error' in handoff ? handoff.error : handoff.promise;
  }

  private async beginWorktreeCapture(
    input: ControlPlaneWorktreeCaptureInput
  ): Promise<ControlRequestHandoff> {
    const requestId = crypto.randomUUID();
    const frame: ControlPlaneWrapperFrame =
      input.operation === 'snapshot'
        ? { type: 'worktree.snapshot', requestId, session: input.session, payload: input.payload }
        : { type: 'worktree.summary', requestId, session: input.session, payload: input.payload };
    return this.beginWrapperControlRequest(frame);
  }

  /**
   * Session DO -> Sandbox DO. Forwards one Sync/Restack request to the wrapper
   * and returns its shared `worktreeBranchOperationResult`. The reply budget is
   * the longer git-operation bound (fetch + rebase + push), not the 30s
   * capture bound: these operations force-push with a lease, so a premature
   * timeout would report failure for work that then completes.
   */
  async worktreeGit(input: ControlPlaneWorktreeGitInput): Promise<ControlPlaneControlResult> {
    await this.initialized;
    const parsed = controlPlaneWorktreeGitInputSchema.parse(input);
    const handoff = await this.enqueue(() => this.beginWorktreeGit(parsed));
    return 'error' in handoff ? handoff.error : handoff.promise;
  }

  private async beginWorktreeGit(
    input: ControlPlaneWorktreeGitInput
  ): Promise<ControlRequestHandoff> {
    const requestId = crypto.randomUUID();
    const frame: ControlPlaneWrapperFrame = {
      type: 'worktree.git',
      requestId,
      session: input.session,
      payload: input.payload,
    };
    // A lost reply after a lease push leaves the outcome unknown, so a timeout must not invite a retry.
    return this.beginWrapperControlRequest(
      frame,
      CONTROL_PLANE_WORKTREE_GIT_TIMEOUT_MS,
      controlRequestFailure(
        'operation_outcome_unknown',
        'The sandbox did not answer the branch operation in time; it may have completed',
        false
      )
    );
  }

  /**
   * Session DO -> Sandbox DO (spec §10). Forwards exactly one terminal
   * create/resize/close/connect request to the wrapper and returns its result.
   * Like worktree captures, only the bind/pending/write happen under the serial
   * queue; the reply is awaited outside it.
   */
  async terminal(input: ControlPlaneTerminalInput): Promise<ControlPlaneControlResult> {
    await this.initialized;
    const parsed = controlPlaneTerminalInputSchema.parse(input);
    const handoff = await this.enqueue(() => this.beginTerminalRequest(parsed));
    return 'error' in handoff ? handoff.error : handoff.promise;
  }

  private async beginTerminalRequest(
    input: ControlPlaneTerminalInput
  ): Promise<ControlRequestHandoff> {
    this.fenceWorkspaceSnapshot('terminal', input.session.sessionId);
    return this.beginWrapperControlRequest(terminalRequestFrame(crypto.randomUUID(), input));
  }

  /**
   * Session DO -> Sandbox DO (spec §10). Forwards one allowlisted native Kilo
   * read to the live wrapper. It never starts or wakes an allocation: only a
   * bound wrapper socket answers, so a stopped session returns `not_ready`
   * without any provider call. The socket binding is the allocation and
   * connection fence, so a superseded wrapper cannot answer for its successor.
   */
  async kiloRequest(input: ControlPlaneKiloRequestInput): Promise<ControlPlaneControlResult> {
    await this.initialized;
    const parsed = controlPlaneKiloRequestInputSchema.parse(input);
    const handoff = await this.enqueue(() => this.beginKiloRequest(parsed));
    return 'error' in handoff ? handoff.error : handoff.promise;
  }

  private async beginKiloRequest(
    input: ControlPlaneKiloRequestInput
  ): Promise<ControlRequestHandoff> {
    const frame: ControlPlaneWrapperFrame = {
      type: 'kilo.request',
      requestId: crypto.randomUUID(),
      session: input.session,
      operation: input.operation,
    };
    return this.beginWrapperControlRequest(frame);
  }

  /**
   * Scope records prove workspace ownership, not execution readiness. Physical
   * fetches fence the allocation ref and running state after this passive read.
   */
  async previewTarget(scope: PreviewSandboxScope): Promise<PreviewTargetResult> {
    await this.initialized;
    if ((await this.requireOwner()) !== scope.ownerId) return { status: 'not_running' };
    const workspace = this.workspaceSpec();
    const workspaceOwned = workspace !== null && isSandboxV1Workspace(workspace);
    if (workspaceOwned) {
      if (
        workspace.workspaceId !== scope.scopeId ||
        workspace.spec.owner.userId !== scope.ownerId ||
        workspace.spec.owner.orgId !== scope.organizationId ||
        workspace.desiredState !== 'ready' ||
        !(await this.v1ComputeAdmitted())
      )
        return { status: 'not_running' };
    } else if (!hasPreviewWorkspaceBinding(await listRoutes(this.db), scope)) {
      return { status: 'not_running' };
    }
    const allocation = await this.readAllocation();
    if (workspaceOwned && (allocation.kind !== 'connected' || allocation.allocationId === null)) {
      return { status: 'not_running' };
    }
    const target = resolvePreviewTarget({
      allocationKind: allocation.kind,
      allocationId: allocation.allocationId,
      providerRef: allocation.providerRef,
      provider: this.currentProvider(),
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
    const state = await this.readAllocation();
    if (state.allocationId !== allocationId) return 'not_ready';
    const socket = this.boundWrapperSocket(state);
    if (socket === null) return 'not_ready';
    if (this.readAttachment(socket)?.previewTunnel !== true) return 'outdated';
    return this.trySendFrame(socket, { type: 'preview.tunnel' }) ? 'requested' : 'not_ready';
  }

  /** Worker tunnel route -> Sandbox DO. A read of the allocation, like the demand. */
  async admitPreviewTunnel(allocationId: string, credential: string): Promise<boolean> {
    await this.initialized;
    const event = 'preview_tunnel_admission';
    return this.validateAllocationCredential(allocationId, credential, undefined, event);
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

    const handoff = await this.enqueue(() => this.beginPreviewServicesRequest());
    if ('error' in handoff) {
      if (handoff.error.ok) throw new Error('Unexpected preview service scan result');
      return this.previewServicesHandoffFailure(handoff.error.error);
    }
    const result = await handoff.promise;
    if (!result.ok) this.previewServicesFailure(result.error);
    const parsed = PreviewServicesScanSchema.safeParse(result.result);
    if (!parsed.success) throw new Error('Invalid preview service scan result');
    return { services: parsed.data.services, status: 'running' };
  }

  private async beginPreviewServicesRequest(): Promise<ControlRequestHandoff> {
    return this.beginWrapperControlRequest(
      {
        type: 'preview.list',
        requestId: crypto.randomUUID(),
      },
      Math.min(this.controlRequestTimeoutMs, PREVIEW_SERVICES_CONTROL_TIMEOUT_MS)
    );
  }

  private previewServicesHandoffFailure(
    error: ControlPlaneRequestError
  ): ListPreviewServicesOutput {
    if (PRE_SEND_NOT_READY_MESSAGES.has(error.message)) {
      return { services: [], status: 'not_ready' };
    }
    return this.previewServicesFailure(error);
  }

  private previewServicesFailure(error: ControlPlaneRequestError): never {
    if (error.message === WRAPPER_REQUEST_TIMED_OUT) {
      throw new Error('Preview service discovery timed out');
    }
    throw new Error(`Preview service scan failed (${error.code})`);
  }

  /**
   * Binds one request frame to the connected socket under the serial queue and
   * registers it in the pending map. The wrapper's reply is resolved on the raw
   * socket path, so callers await the returned promise OUTSIDE the queue (spec
   * §10: RPCs return at once). Shared by worktree captures, terminals and the R2
   * worktree-deletion frames. `timeoutMs` overrides the default request bound
   * for operations with a longer legacy bound (worktree deletion).
   */
  private async beginWrapperControlRequest(
    frame: Extract<ControlPlaneWrapperFrame, { requestId: string }>,
    timeoutMs: number = this.controlRequestTimeoutMs,
    timeoutFailure?: ControlPlaneControlResult,
    validateDispatch?: (state: AllocationState, socket: WebSocket) => string | undefined,
    onWrapperReply?: () => void
  ): Promise<ControlRequestHandoff> {
    const state = await this.readAllocation();
    const socket = this.boundWrapperSocket(state);
    if (socket === null) {
      return { error: controlRequestFailure('not_ready', WRAPPER_NOT_CONNECTED, true) };
    }
    if (
      this.requiresSandboxV1() &&
      (frame.type === 'worktree.git' || frame.type.startsWith('terminal.'))
    ) {
      if (!this.workspaceMutable() || this.workspaceStopFlight !== null)
        return {
          error: controlRequestFailure('not_ready', 'The workspace is not available', true),
        };
      this.fenceWorkspaceSnapshot('workspace_mutation');
    }
    const refusal = validateDispatch?.(state, socket);
    if (refusal !== undefined)
      return {
        error: controlRequestFailure(refusal, 'The workspace request is no longer current', true),
      };
    if (frame.type === 'worktree.git' && this.readAttachment(socket)?.worktreeGit !== true) {
      return {
        error: controlRequestFailure(
          'wrapper_upgrade_required',
          'This sandbox must restart with an updated runtime before using Sync or Restack.',
          false
        ),
      };
    }
    if (this.pendingControlRequests.size >= MAX_PENDING_CONTROL_REQUESTS) {
      return {
        error: controlRequestFailure('busy', 'Too many outstanding control requests', true),
      };
    }
    const promise = this.registerPendingControlRequest(
      frame.requestId,
      socket,
      timeoutMs,
      timeoutFailure,
      onWrapperReply
    );
    if (!this.trySendFrame(socket, frame)) {
      this.settlePendingControlRequest(
        frame.requestId,
        controlRequestFailure('not_ready', WRAPPER_WRITE_FAILED, true)
      );
      return { error: controlRequestFailure('not_ready', WRAPPER_WRITE_FAILED, true) };
    }
    return { promise };
  }

  private registerPendingControlRequest(
    requestId: string,
    socket: WebSocket,
    timeoutMs: number = this.controlRequestTimeoutMs,
    timeoutFailure = controlRequestFailure('not_ready', WRAPPER_REQUEST_TIMED_OUT, true),
    onWrapperReply?: () => void
  ): Promise<ControlPlaneControlResult> {
    return new Promise<ControlPlaneControlResult>(resolve => {
      const timer = setTimeout(() => {
        this.pendingControlRequests.delete(requestId);
        resolve(timeoutFailure);
      }, timeoutMs);
      this.pendingControlRequests.set(requestId, { socket, resolve, timer, onWrapperReply });
    });
  }

  private settlePendingControlRequest(requestId: string, result: ControlPlaneControlResult): void {
    const pending = this.pendingControlRequests.get(requestId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.pendingControlRequests.delete(requestId);
    pending.resolve(result);
  }

  /**
   * Resolves every request bound to a closed socket at once, so a dropped
   * wrapper does not leave callers waiting the full request timeout.
   */
  private settlePendingForSocket(socket: WebSocket, result: ControlPlaneControlResult): void {
    for (const [requestId, pending] of this.pendingControlRequests) {
      if (pending.socket === socket) this.settlePendingControlRequest(requestId, result);
    }
  }

  /**
   * Resolves a pending control request from a wrapper result frame. Runs on the
   * raw socket message path (before the serial queue) so a queued request that
   * awaits its own result cannot deadlock the queue.
   */
  private resolvePendingControlResult(ws: WebSocket, message: string | ArrayBuffer): void {
    let parsed: unknown;
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!isCorrelatedResultFrame(parsed)) {
      return;
    }
    const result = controlPlaneWrapperFrameSchema.safeParse(parsed);
    if (!result.success || !isCorrelatedResultFrame(result.data)) {
      return;
    }
    const frame = result.data;
    const pending = this.pendingControlRequests.get(frame.requestId);
    if (pending?.socket !== ws) return;
    pending.onWrapperReply?.();
    this.settlePendingControlRequest(
      frame.requestId,
      frame.ok ? { ok: true, result: frame.result } : { ok: false, error: frame.error }
    );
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
      pin: this.providerPin,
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
      allowlist: this.providerPin?.egressAllowlist,
      audit: this.providerPin?.egressAudit === true,
    }),
    networkSecretExcludedUrls: () => [
      ...(this.env.WORKER_URL ? [this.env.WORKER_URL] : []),
      CLOUD_AGENT_SESSION_SYNC_ORIGIN,
    ],
  });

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
    const workspace = this.workspaceSpec();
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
        this.currentProvider() !== 'cloudflare-containers' ||
        alias?.purpose !== 'secret' ||
        alias.sandboxId !== this.sandboxId
      )
        return null;
      const authority = this.workspaceNetworkSecretAuthority();
      if (authority === null) return null;
      const allocation = await this.readAllocation();
      if (allocation.kind === 'stopped' || allocation.kind === 'stopping') return null;
      if (this.outboundContainerIdFor() !== input.outboundContainerId) return null;
      const grantAuthority: NetworkSecretAuthority = {
        userId: authority.ownerId,
        sandboxId: this.sandboxId,
        provider: this.currentProvider(),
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
    const allocation = await this.readAllocation();
    return {
      sandboxId: this.sandboxId,
      ownerId: await this.requireOwner(),
      provider: this.currentProvider(),
      containmentEnabled: this.credentialContainmentEnabled(),
      allocation,
      outboundContainerId:
        allocation.kind === 'stopped' || allocation.kind === 'stopping'
          ? null
          : this.outboundContainerIdFor(),
      physicalName: this.providerPin?.allocationName ?? this.sandboxId,
      byoc: this.providerPin?.byoc,
      locator: this.providerPin?.locator ?? null,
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
        const state = await this.readAllocation();
        const currentFence = this.runtimeProxyFenceFor(state);
        if (currentFence === null) return null;
        const origin = await this.admitRuntimeProxyOrigin(currentFence.allocationId, input);
        if (origin === null) {
          return null;
        }
        const fence = { ...currentFence, ...origin };
        const owner = await this.requireOwner();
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
   * caller is the Worker facade behind the strict origin gate: the request must
   * prove it left this allocation's egress, the wrapper must have negotiated
   * signing, every live route must agree on one personal identity, and the
   * sandbox must still have attempts left for the current UTC day.
   */
  async authorizeGitCommitSigning(input: {
    sessionId: string;
    fence: ControlRuntimeCredentialProxyFence;
    originProof?: string;
  }): Promise<GitCommitSigningAuthorization> {
    await this.initialized;
    return this.enqueue<GitCommitSigningAuthorization>(async () => {
      const provider = this.currentProvider();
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
      const state = await this.readAllocation();
      const fence = this.runtimeProxyFenceFor(state);
      if (fence === null || !sameRuntimeProxyControlBinding(input.fence, fence)) {
        return deny('runtime_binding_changed');
      }
      // The strict gate: no rollout allowlist, no local-facade bypass and no
      // unmarked-allocation fallback. An unsupported provider fails closed.
      if (!PROVIDER_DESCRIPTORS[provider].addsRuntimeProxyOriginProof) {
        return deny('provider_unsupported');
      }
      const origin = await runtimeProxyOriginStatus({
        storage: this.ctx.storage.kv,
        env: this.env,
        ctx: this.ctx,
        owner: { userId: (await this.requireOwner()) ?? undefined },
        provider,
        allocationId: fence.allocationId,
        outboundId: this.outboundContainerIdFor(),
        presented: typeof input.originProof === 'string' ? input.originProof : undefined,
      });
      if (origin !== 'verified') return deny('origin_unverified');
      const socket = this.boundWrapperSocket(state);
      if (socket === null || !this.wrapperSupportsGitSigning(socket)) {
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
  async bindRuntimeCredentialProxyHandle(input: {
    ownerId: string;
    sessionId: string;
    kiloSessionId: string;
    directory: string;
    handle: string;
  }): Promise<{ bound: true }> {
    await this.initialized;
    if (
      typeof input.handle !== 'string' ||
      input.handle.length === 0 ||
      input.handle.length > 4096
    ) {
      throw new Error('Invalid runtime credential proxy handle');
    }
    return this.enqueue(async () => {
      const owner = await this.requireOwner();
      if (owner === null || owner !== input.ownerId) {
        throw new Error('Sandbox owner mismatch');
      }
      const route = await readRoute(this.db, input.sessionId);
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
      const claims = await verifyRuntimeCredentialProxyHandle(this.env, input.handle, this.ctx);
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
        const current = this.runtimeProxyFenceFor(await this.readAllocation());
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
      if (!(await this.applyCandidateGrantPolicy(updated))) {
        throw new Error('Sandbox credential policy is unavailable');
      }
      writeScopeGrant(this.db, updated);
      return { bound: true };
    });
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
    const owner = await this.requireOwner();
    if (owner === null || owner !== claims.userId) return { type: 'denied' };
    const fence = this.runtimeProxyFenceFor(await this.readAllocation());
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
          this.scopeBackingTokenMs(),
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
      const latestFence = this.runtimeProxyFenceFor(await this.readAllocation());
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
        const state = await this.readAllocation();
        await failReadyRoutesForScope(
          this.routeContext(state),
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
   * cannot become a second source of truth, and the caller must own the sandbox
   * (B3 review 5).
   */
  async updateNetworkPolicy(input: {
    ownerId: string;
    networkPolicy?: unknown;
    requiredContainment: CredentialContainmentRequirements;
  }): Promise<void> {
    await this.initialized;
    await this.enqueue(async () => {
      const owner = await this.requireOwner();
      if (owner === null || owner !== input.ownerId) {
        throw new Error('Sandbox owner mismatch');
      }
      if (PROVIDER_DESCRIPTORS[this.currentProvider()].credentialTransport !== 'network-policy') {
        throw new Error('Sandbox network policy requires a Vercel provider');
      }
      const state = await this.readAllocation();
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
      if (!(await this.refreshVercelNetworkPolicy())) {
        throw new Error('Sandbox credential policy is unavailable');
      }
    });
  }

  async reportStartupFailure(input: {
    allocationId: string;
    credential: string;
    code: StartupFailureCode;
  }): Promise<boolean> {
    await this.initialized;
    return this.enqueue(async () => {
      const state = await this.readAllocation();
      if (
        (state.kind !== 'creating' && state.kind !== 'starting') ||
        !(await this.validateAllocationCredential(input.allocationId, input.credential))
      )
        return false;
      logControlDiagnostic('runtime_startup_failed', {
        allocationId: input.allocationId,
        code: input.code,
      });
      if (
        (input.code === 'workspace_restore_failed' ||
          input.code === 'workspace_restore_unavailable') &&
        (await this.failPendingWorkspaceRestore(
          state,
          input.code === 'workspace_restore_failed' ? 'provenance' : 'transient'
        ))
      )
        return true;
      await this.applyEvent({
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
    if (url.pathname === '/status-stream') {
      return this.enqueue(async () => {
        const owner = await this.requireOwner();
        const sessionId = url.searchParams.get('sessionId');
        if (owner === null || owner !== url.searchParams.get('ownerId') || !sessionId)
          return new Response('Sandbox owner mismatch', { status: 403 });
        const allocation = await this.readAllocation();
        const parsedIdentity = workspaceSnapshotIdentitySchema.safeParse({
          sandboxId: this.sandboxId,
          userId: owner,
          workspaceId: url.searchParams.get('workspaceId'),
          directory: url.searchParams.get('directory'),
          orgId: url.searchParams.get('orgId') ?? undefined,
        });
        const identity = parsedIdentity.success ? parsedIdentity.data : null;
        const utsSocket = utsSocketRecordFromHeaders(request.headers);
        const attachment = {
          kind: 'sandbox-status',
          sessionId,
          identity,
          ...utsSocketLiveness(utsSocket),
        };
        if (utsSocketAuthorizationExpired(attachment, Date.now())) {
          return new Response('Session expired', { status: 401 });
        }
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1], ['sandbox-status']);
        pair[1].serializeAttachment(attachment);
        if (utsSocket !== null) {
          try {
            await this.armAlarm(allocation);
          } catch (error) {
            closeWebSocketQuietly(pair[1], 1011, 'Sandbox status connection failed');
            throw error;
          }
        }
        if (
          pair[1].readyState === WebSocket.OPEN &&
          this.statusSocketMayReceive(pair[1], attachment)
        ) {
          this.sendStatusSnapshot(pair[1], sessionId, allocation, identity);
        }
        return new Response(null, { status: 101, webSocket: pair[0] });
      });
    }
    const token = parseSandboxLaunchBearer(request.headers.get('Authorization'));
    if (token === null)
      return new Response('Invalid or missing Authorization header', { status: 401 });
    const secret = await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx).catch(
      () => null
    );
    if (!secret) return new Response('Authentication unavailable', { status: 503 });
    const launch = verifySandboxLaunchCredential(token, secret);
    return this.enqueue(async () => {
      if (
        launch === null ||
        launch.sandboxId !== this.sandboxId ||
        !(await this.validateAllocationCredential(launch.allocationId, launch.credential))
      ) {
        return rejectSandboxWrapperUpgrade();
      }
      this.expireUnboundSockets(Date.now());
      const candidates = this.ctx.getWebSockets().filter(ws => {
        const attachment = this.readAttachment(ws);
        return (
          ws.readyState === WebSocket.OPEN &&
          attachment?.helloDeadlineAt !== undefined &&
          attachment.allocationId === launch.allocationId
        );
      });
      if (candidates.length >= 2) {
        const pair = new WebSocketPair();
        pair[1].accept();
        pair[1].close(1013, 'Handshake capacity');
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      const observedRuntime = readObservedRuntimeVersions(request.headers);
      pair[1].serializeAttachment({
        credential: launch.credential,
        allocationId: launch.allocationId,
        ...(request.headers.get(WORKTREE_RUNTIME_HEADER) === WORKTREE_RUNTIME_VERSION
          ? { runtimeCapability: 'worktree' as const }
          : {}),
        ...(request.headers.get(WORKSPACE_CONFIGURATION_HEADER) === WORKSPACE_CONFIGURATION_VERSION
          ? { workspaceConfiguration: true as const }
          : {}),
        ...(request.headers.get(RUNTIME_INSTRUCTIONS_HEADER) === RUNTIME_INSTRUCTIONS_VERSION
          ? { runtimeInstructions: true as const }
          : {}),
        ...(request.headers.get(RUNTIME_WEB_SEARCH_HEADER) === RUNTIME_WEB_SEARCH_VERSION
          ? { runtimeWebSearch: true as const }
          : {}),
        ...(request.headers.get(REVIEW_PUBLICATION_HEADER) === REVIEW_PUBLICATION_VERSION
          ? { reviewPublication: true as const }
          : {}),
        ...(request.headers.get(CLOUD_WAKEUP_HEADER) === CLOUD_WAKEUP_CAPABILITY
          ? { cloudWakeups: true as const }
          : {}),
        ...runtimeHarnessField(parseRuntimeHarness(request.headers.get(RUNTIME_HARNESS_HEADER))),
        ...(observedRuntime.kiloCliVersion === null
          ? {}
          : { kiloCliVersion: observedRuntime.kiloCliVersion }),
        ...(observedRuntime.wrapperVersion === null
          ? {}
          : { wrapperVersion: observedRuntime.wrapperVersion }),
        helloDeadlineAt: Date.now() + this.sandboxTimers().wrapperHelloMs,
      } satisfies WrapperSocketAttachment);
      await this.armAlarm(await this.readAllocation());
      return new Response(null, { status: 101, webSocket: pair[0] });
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.initialized;
    if (this.isStatusSocket(ws)) return;
    // Bulk data frames never enter the serial lifecycle queue: a long stdout or
    // file transfer must not delay a heartbeat, a grant renewal or a prepare.
    // The bound socket is resolved from the durable allocation and attachment,
    // not an in-memory field that a hibernation clears.
    if ((await this.boundSandboxSocket()) === ws) {
      this.sandboxWrapperSocket = ws;
      if (this.handleSandboxDataFrame(message)) return;
    }
    // Resolve an outstanding control request before the serial queue so the
    // queued request that awaits it cannot block its own reply.
    this.resolvePendingControlResult(ws, message);
    const admission = await this.enqueue(() => this.handleFrame(ws, message));
    if (!admission) return;
    try {
      const decision = await validateProviderHello(
        admission,
        this.sandboxTimers().providerStopAttemptMs
      );
      await this.enqueue(() => this.finishHello(ws, admission, decision));
    } finally {
      this.pendingProviderHellos.delete(ws);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.initialized;
    if (this.sandboxWrapperSocket === ws) this.sandboxWrapperSocket = null;
    for (const [id, socket] of this.workspaceUploads)
      if (socket === ws) this.workspaceUploads.delete(id);
    if (this.isStatusSocket(ws)) {
      ws.close();
      return;
    }
    // Fail every request bound to this socket at once; do not wait the timeout.
    this.settlePendingForSocket(ws, controlRequestFailure('not_ready', WRAPPER_DISCONNECTED, true));
    await this.enqueue(async () => {
      const attachment = this.readAttachment(ws);
      if (attachment?.allocationId === undefined || attachment.connectionId === undefined) {
        ws.serializeAttachment({ credential: null });
        await this.armAlarm(await this.readAllocation());
        return;
      }
      await this.applyEvent({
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
    const recheck = () =>
      recheckUtsSockets(this.ctx.getWebSockets('sandbox-status'), record =>
        checkUtsSocketRevocation(this.env, promise => this.ctx.waitUntil(promise), record)
      );
    if (await runSocketOnlyAlarm(this.ctx.storage, () => this.utsSocketAlarmAt(), recheck)) {
      return;
    }
    try {
      await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.reconcileProviderLaunch, () =>
        this.reconcileProviderLaunch()
      );
      await this.enqueue(async () => {
        try {
          await recheck();
          await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.expireUnboundSockets, async () =>
            this.expireUnboundSockets(Date.now())
          );
          await this.runAlarmObligation(
            SANDBOX_ALARM_OBLIGATIONS.redispatchWorkspaceStops,
            async () => this.redispatchPendingWorkspaceStops()
          );
          let state = await this.readAllocation();
          await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.providerDeadline, async () => {
            const deadline = await providerDeadline(this.provider, state);
            if (deadline !== undefined && Date.now() >= deadline.at) {
              await this.applyEvent({
                type: 'provider-failed',
                at: Date.now(),
                reason: deadline.reason,
              });
              state = await this.readAllocation();
            }
          });
          await this.runAlarmObligation(
            SANDBOX_ALARM_OBLIGATIONS.billingAdmissionDeadline,
            async () => {
              const admissionDeadline =
                state.kind === 'creating' &&
                providerSupports(this.currentProvider(), 'meteredBilling')
                  ? await storedNativeBillingAdmissionDeadlineAt(
                      this.ctx.storage,
                      await listRoutes(this.db),
                      state.allocationId
                    )
                  : undefined;
              if (
                admissionDeadline !== undefined &&
                Date.now() >= admissionDeadline &&
                state.allocationId !== null
              ) {
                await this.failCreationRoutesNow(state.allocationId, false, 'billing_unavailable');
                state = await this.readAllocation();
              }
            }
          );
          await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.expiredRoutes, async () =>
            failExpiredRoutes(this.routeContext(state))
          );
          await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.renewRouteGrants, async () =>
            this.renewDueRouteGrants(state)
          );
          await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.routeRetry, async () => {
            if (
              state.kind === 'stopped' &&
              !this.createInFlight &&
              (await routeRetryAllowed(this.routeContext(state)))
            ) {
              await this.applyEvent({
                type: 'ensure',
                at: Date.now(),
                allocationId: crypto.randomUUID(),
              });
              state = await this.readAllocation();
            }
          });
          if (state.kind === 'creating' && this.createInFlight) {
            // N2: the in-flight attempt owns the create deadline and dispatches
            // its own result, so the tick waits. The alarm keeps its backstop.
            return;
          }
          let restoreFailed = false;
          let restoreCheckFailed = false;
          const restoreRetryAt = this.alarmBackoffUntil.get(
            SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline
          );
          if (restoreRetryAt !== undefined && Date.now() < restoreRetryAt) {
            // The previous restore check failed and is still waiting to retry.
            restoreCheckFailed = true;
          } else {
            try {
              if (
                state.kind === 'starting' &&
                state.firstConnectDeadlineAt !== null &&
                Date.now() >= state.firstConnectDeadlineAt
              )
                restoreFailed = await this.failPendingWorkspaceRestore(state, 'transient');
              this.alarmBackoffUntil.delete(SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline);
            } catch (error) {
              restoreCheckFailed = true;
              this.alarmBackoffUntil.set(
                SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline,
                Date.now() + ALARM_FAILURE_BACKOFF_MS
              );
              this.logAlarmObligationFailure(
                SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline,
                error
              );
            }
          }
          // A failed restore check must not let the generic tick stop the allocation.
          if (restoreFailed || restoreCheckFailed) return;
          await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.allocationTick, async () => {
            await this.applyEvent({
              type: 'tick',
              at: Date.now(),
              nextAllocationId: crypto.randomUUID(),
              retryAllowed: await this.retryAllowed(),
            });
          });
          await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.readyRuntimeRefresh, async () => {
            this.launchReadyRuntimeRefresh(await this.readAllocation());
          });
          await this.runAlarmObligation(
            SANDBOX_ALARM_OBLIGATIONS.workspacePrepareDeadline,
            async () => this.reconcileWorkspacePrepareDeadline()
          );
          await this.runAlarmObligation(
            SANDBOX_ALARM_OBLIGATIONS.workspaceProcessSignals,
            async () => this.reconcileWorkspaceProcessSignals(await this.readAllocation())
          );
          await this.runAlarmObligation(SANDBOX_ALARM_OBLIGATIONS.workspacePrepareGrant, async () =>
            this.expireWorkspacePrepareGrant()
          );
        } finally {
          const retryAt = this.ctx.storage.kv.get<number>(WORKSPACE_DELETION_RETRY_AT_KEY);
          if (retryAt !== undefined && retryAt <= Date.now()) {
            this.ctx.storage.kv.put(
              WORKSPACE_DELETION_RETRY_AT_KEY,
              Date.now() + ALARM_FAILURE_BACKOFF_MS
            );
          }
          await this.armAlarm(await this.readAllocation());
        }
      });
    } finally {
      this.ctx.waitUntil(
        this.sweepWorkspaceArtifactOrphans().catch(error =>
          this.logAlarmObligationFailure(SANDBOX_ALARM_OBLIGATIONS.workspaceArtifactSweep, error)
        )
      );
      this.ctx.waitUntil(
        this.captureIdleWorkspaceSnapshot().catch(error =>
          this.logAlarmObligationFailure(SANDBOX_ALARM_OBLIGATIONS.workspaceSnapshotCapture, error)
        )
      );
      const workspace = this.workspaceSpec();
      if (workspace?.desiredState === 'deleted' && (await this.workspaceDeletionPending(workspace)))
        this.ctx.waitUntil(this.finishWorkspaceDeletion(workspace));
      if (this.retainedWorkspaceDeletion() || this.retainedWorkspaceRelease()) {
        this.ctx.waitUntil(
          Promise.all([
            this.reconcileRetainedWorkspaceDeletion(),
            this.reconcileRetainedWorkspaceRelease(),
          ])
            .catch(error => {
              logControlDiagnostic('retained_workspace_deletion_failed', {
                sandboxId: this.sandboxId,
                error: error instanceof Error ? error.name : 'unknown',
              });
            })
            .finally(() => this.enqueue(async () => this.armAlarm(await this.readAllocation())))
        );
      }
    }
  }

  /** One obligation failing must not leave the remaining work unscheduled. */
  private async runAlarmObligation(
    obligation: SandboxAlarmObligation,
    task: () => Promise<unknown> | void
  ): Promise<void> {
    const retryAt = this.alarmBackoffUntil.get(obligation);
    if (retryAt !== undefined && Date.now() < retryAt) return;
    try {
      await task();
      this.alarmBackoffUntil.delete(obligation);
    } catch (error) {
      this.alarmBackoffUntil.set(obligation, Date.now() + ALARM_FAILURE_BACKOFF_MS);
      this.logAlarmObligationFailure(obligation, error);
    }
  }

  private logAlarmObligationFailure(obligation: SandboxAlarmObligation, error: unknown): void {
    logControlDiagnostic(
      'sandbox_alarm_obligation_failed',
      {
        sandboxId: this.sandboxId,
        obligation,
        error: error instanceof Error ? error.name : 'unknown',
      },
      'error'
    );
  }

  private async initializeStorage(): Promise<void> {
    const generation = await this.ctx.storage.get<unknown>(GENERATION_KEY);
    if (generation === undefined) {
      const cutover = await this.readLegacyCutover();
      const retainedBilling = new Map<string, unknown>();
      for (const prefix of ['container-usage:', 'vercel-billing:']) {
        for (const [key, value] of await this.ctx.storage.list({ prefix })) {
          retainedBilling.set(key, value);
        }
      }
      // Build the adapter before erasing anything. A construction failure must
      // leave the persisted IDs, provider ref and pin available for a retry.
      const pin = this.cutoverPin(cutover);
      const provider = this.createProviderAdapter(pin);
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.put(GENERATION_KEY, GENERATION);
      await migrate(this.db, migrations);
      for (const [key, value] of retainedBilling) await this.ctx.storage.put(key, value);
      this.providerPin = pin;
      this.provider = provider;
      const state: AllocationState = {
        ...initialAllocationState(),
        ...(cutover.providerRef === null
          ? {}
          : {
              kind: 'stopping' as const,
              providerRef: cutover.providerRef,
              // The backstop is the first ladder attempt: init must not run the
              // stop inline, so the alarm resumes it (H2).
              stopAt: Date.now() + this.sandboxTimers().providerStopAttemptMs,
            }),
      };
      await this.writeAllocation(state);
      await this.writeProviderPin(pin);
      await this.armAlarmOnColdStart(state);
      return;
    }
    await migrate(this.db, migrations);
    this.ctx.storage.kv.delete('session_disk_snapshot:v1');
    this.ctx.storage.kv.delete('session_disk_allocation:v1');
    const row = await this.readAllocationRow();
    if (row === null) return;
    const pin = (await this.readProviderPin()) ?? this.defaultPin('cloudflare');
    this.providerPin = pin;
    this.provider = this.createProviderAdapter(pin);
    let state = rowToState(row);
    const routes = this.db.select().from(routesTable).all();
    if (
      (pin.containment && (!pin.containment.kilocode || !pin.containment.github)) ||
      listScopeGrants(this.db).some(grant => grant.containmentEnabled === false) ||
      routes.some(
        route =>
          route.grant?.trimStart().startsWith('{') ||
          (route.state === 'ready' &&
            route.credential_source !== null &&
            (route.grant === null || readScopeGrant(this.db, route.grant) === null))
      )
    ) {
      // Per-route snapshots do not identify which sibling's aliases the runtime installed.
      const now = Date.now();
      const stopped = reduceAllocation(
        state,
        { type: 'stop-requested', at: now, reason: 'agent_restarted' },
        this.sandboxTimers()
      ).state;
      state =
        state.kind !== 'stopping' && stopped.kind === 'stopping'
          ? { ...stopped, stopPending: true, stopAt: now }
          : stopped;
      this.db.transaction(tx => {
        retireScopeGrants(tx, this.ctx.storage.kv);
        for (const route of routes) {
          tx.update(routesTable)
            .set({
              grant: null,
              ...(route.state === 'failed' ? {} : { state: 'failed', reason: 'agent_restarted' }),
              updated_at: now,
            })
            .where(eq(routesTable.session_id, route.session_id))
            .run();
        }
        tx.update(allocationTable)
          .set(stateToRow(state))
          .where(eq(allocationTable.id, ALLOCATION_ROW_ID))
          .run();
      });
      for (const route of routes) {
        if (route.state === 'failed') continue;
        this.notifications.enqueue(route.session_id, {
          kind: 'route',
          payload: {
            state: route.state === 'ready' ? 'lost' : 'failed',
            attemptId: route.attempt_id,
            reason: 'agent_restarted',
          },
        });
      }
    }
    await this.armAlarmOnColdStart(state);
  }

  /**
   * A cold start runs in the constructor, before the alarm handler of a wake.
   * Replacing the pending alarm there cancels that delivery, and the next wake
   * repeats it, so the handler never runs. Keep the pending alarm and advance
   * it only when this start owns an earlier instant: the immediate stop that
   * retires legacy credential grants must not wait for a later alarm.
   */
  private async armAlarmOnColdStart(state: AllocationState): Promise<void> {
    const maintenanceAt = await this.maintenanceAlarmAt(state);
    const existing = await this.ctx.storage.getAlarm();
    const at = firstAlarmAt(maintenanceAt, this.utsSocketAlarmAt());
    const previous = this.ctx.storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
    const keepEarlier = existing !== null && (at === null || existing <= at);
    saveMaintenanceAlarmAt(
      this.ctx.storage,
      keepEarlier
        ? firstAlarmAt(previous === undefined ? existing : previous, maintenanceAt)
        : maintenanceAt
    );
    if (at === null) return;
    if (existing === null || at < existing) {
      await this.ctx.storage.setAlarm(at);
      logAlarmSchedule({
        entrypoint: 'SandboxControl',
        objectName: this.sandboxId,
        source: 'cold_start',
        alarmAt: at,
        replacedAt: existing,
      });
    }
  }

  private currentProvider(): AgentSandboxProvider {
    return this.providerPin?.provider ?? 'cloudflare-containers';
  }

  private cutoverPin(cutover: LegacyCutover): StoredProviderPin {
    return {
      provider: cutover.provider,
      allocationName: cutover.allocationName ?? this.sandboxId,
      configuration: cutover.configuration ?? { provider: cutover.provider },
      locator: cutover.vercelLocator,
      billing: cutover.billing,
      containment: null,
    };
  }

  private defaultPin(provider: AgentSandboxProvider): StoredProviderPin {
    return {
      provider,
      allocationName: this.sandboxId,
      configuration: { provider },
      locator: null,
      billing: null,
      containment: null,
    };
  }

  /** An egress request needs a provider that enforces it and an isolated sandbox. */
  private egressRequestAllowed(
    provider: AgentSandboxProvider,
    sandboxKind: SandboxKind | undefined,
    request: EgressRequest
  ): boolean {
    if (request.egressMode !== 'allowlist' && request.egressAudit !== true) return true;
    return (
      egressRequestSupported(provider, request) &&
      (sandboxKind === undefined ? this.sandboxId.startsWith('ses-') : sandboxKind === 'isolated')
    );
  }

  private pinFromInput(
    input: EnsureAllocationInput,
    repositoryUrl?: string,
    networkSecrets: readonly NetworkSecretGrant[] = [],
    cloudAgentMcp?: boolean
  ): StoredProviderPin {
    const policy = egressPolicySchema.safeParse(input);
    if (!policy.success) throw new ProviderCreationError('invalid_configuration');
    if (!sandboxKindMatchesKey(this.sandboxId, input.sandboxKind)) {
      throw new Error('Sandbox selection kind does not match the sandbox key');
    }
    // `ensureAllocation` forwards its input unparsed, so an unknown id must
    // fail as a creation error rather than a descriptor lookup `TypeError`.
    const parsedProvider = agentSandboxProviderSchema.safeParse(
      input.provider ?? 'cloudflare-containers'
    );
    if (!parsedProvider.success) throw new ProviderCreationError('invalid_configuration');
    const provider = parsedProvider.data;
    if (!this.egressRequestAllowed(provider, input.sandboxKind, policy.data)) {
      throw new ProviderCreationError('invalid_configuration');
    }
    const { requiresCustomerCredential } = PROVIDER_DESCRIPTORS[provider];
    if (input.byoc && !requiresCustomerCredential)
      throw new Error('This provider does not accept customer credentials');
    if (requiresCustomerCredential && !input.byoc)
      throw new ByocVercelProviderError('byoc_credential_missing');
    return {
      provider,
      allocationName: input.allocationName ?? this.sandboxId,
      configuration: input.configuration ?? { provider },
      locator: input.locator ?? null,
      billing: input.byoc ? null : (input.billing ?? null),
      containment: getWorktreeCredentialContainment(),
      ...(input.sandboxKind ? { sandboxKind: input.sandboxKind } : {}),
      ...(policy.data.egressMode !== 'allowlist'
        ? {}
        : {
            egressAllowlist: buildNativeEgressAllowlist({
              allowlist: policy.data.egressAllowlist ?? [],
              networkSecretHosts: networkSecrets.flatMap(secret => secret.allowedHosts),
              env: this.env,
              repositoryUrl,
              cloudAgentMcp,
            }),
          }),
      ...(input.byoc ? { byoc: input.byoc } : {}),
      ...(policy.data.egressAudit === true ? { egressAudit: true } : {}),
      // Only an EC2 stack proxy needs the list: it terminates TLS for these hosts in open mode too.
      ...(provider === 'aws-ec2' && networkSecrets.length > 0
        ? {
            networkSecretHosts: [
              ...new Set(networkSecrets.flatMap(secret => secret.allowedHosts)),
            ].sort(),
          }
        : {}),
    };
  }

  private async readLegacyCutover(): Promise<LegacyCutover> {
    const [kindRaw, configRaw, locatorRaw, allocationRaw, billingRaw] = await Promise.all([
      this.ctx.storage.get<unknown>('provider_kind'),
      this.ctx.storage.get<unknown>('provider_configuration'),
      this.ctx.storage.get<unknown>('provider_locator'),
      this.ctx.storage.get<unknown>('sandbox_allocation_state'),
      this.ctx.storage.get<unknown>('billing_input'),
    ]);
    // A fresh DO has no legacy state and starts on the current native runtime.
    // Any legacy storage keeps its historical default (cloudflare) so the
    // factory can refuse it instead of silently migrating the allocation.
    const hasLegacyStorage = [kindRaw, configRaw, locatorRaw, allocationRaw, billingRaw].some(
      value => value !== undefined
    );
    let provider: AgentSandboxProvider = hasLegacyStorage ? 'cloudflare' : 'cloudflare-containers';
    let configuration: SandboxProviderConfiguration | null = null;
    const parsedConfiguration = sandboxProviderConfigurationSchema.safeParse(configRaw);
    if (parsedConfiguration.success) {
      provider = parsedConfiguration.data.provider;
      configuration = parsedConfiguration.data;
    } else if (typeof kindRaw === 'string') {
      const kind = agentSandboxProviderSchema.safeParse(kindRaw);
      if (kind.success) provider = kind.data;
    }
    const locator = vercelProviderLocatorSchema.safeParse(locatorRaw);
    let providerRef: string | null = null;
    let allocationName: string | null = null;
    if (isRecord(allocationRaw)) {
      const state = allocationRaw.state;
      const target = isRecord(state) ? state.target : undefined;
      if (isRecord(target)) {
        if (typeof target.providerRef === 'string') providerRef = target.providerRef;
        if (typeof target.allocationName === 'string') allocationName = target.allocationName;
      }
    }
    return {
      provider,
      providerRef,
      allocationName,
      configuration,
      vercelLocator: locator.success ? locator.data : null,
      billing: (() => {
        if (billingRaw === undefined) return null;
        try {
          return parseSandboxBillingInput(billingRaw);
        } catch {
          return null;
        }
      })(),
    };
  }

  private async applyEvent(event: AllocationEvent): Promise<AllocationState> {
    const previous = await this.readAllocation();
    const timers = { ...this.sandboxTimers() };
    if (this.requiresSandboxV1()) {
      if (
        !this.workspaceMutable() &&
        (event.type === 'ensure' || (event.type === 'tick' && previous.kind === 'creating'))
      )
        return previous;
      if (event.type === 'ensure' && previous.unconfirmedProviderRef !== null) return previous;
      timers.idleMs = this.sandboxIdleTimeoutMs(previous);
      if (event.type === 'tick' && this.workspaceMutable()) {
        if (previous.kind === 'disconnected' && this.workspaceComputeIsDurable()) {
          const reconnectAt = this.workspaceReconnectAt(previous);
          if (reconnectAt !== null && event.at >= reconnectAt)
            this.ctx.waitUntil(this.startWorkspaceStop(false, previous));
          return previous;
        }
        if (previous.kind === 'connected') {
          if (event.at >= this.workspaceAdmissionCheckAt()) {
            this.ctx.storage.kv.put(
              COMPUTE_ADMISSION_CHECK_KEY,
              event.at + COMPUTE_ADMISSION_RETRY_MS
            );
            if (this.workspaceStopFlight === null)
              this.ctx.waitUntil(this.recheckWorkspaceLease(previous));
          }
          if (this.workspaceIdleDue(previous, event.at))
            this.ctx.waitUntil(this.startWorkspaceStop(true));
          // Keep heartbeat liveness checks. The workspace owns idle release.
          timers.idleMs = Infinity;
        }
      }
    }
    if (
      (this.provider.environmentSnapshots !== undefined ||
        (this.requiresSandboxV1() && this.provider.workspaceSnapshots !== undefined)) &&
      (event.type === 'ensure' || event.type === 'tick')
    ) {
      const routes = await listRoutes(this.db);
      const owner = this.snapshotOwner(routes);
      const workspace = this.workspaceSpec();
      const specOwned = isSandboxV1Workspace(workspace);
      const skip =
        owner === null || specOwned
          ? 'missing_descriptor'
          : workspaceSnapshotRestoreSkip(this.db, owner, routes, route =>
              this.workspaceSnapshotRouteEligible(route)
            );
      const workspaceTail =
        owner !== null &&
        (skip === undefined ||
          (skip === 'missing_descriptor' &&
            readWorkspaceSnapshotRaw(this.db, owner.workspaceId) !== undefined));
      const environmentRequired = specOwned
        ? (workspace?.spec.environmentSetupCommandCount ?? 0) > 0
        : routes.some(
            route =>
              route.state === 'preparing' && (route.spec.environmentSetupCommandCount ?? 0) > 0
          );
      if (workspaceTail || environmentRequired) {
        timers.providerCreateMs = DEADLINE_MS.repositoryStartup;
      }
    }
    const { state, effects, stopReason, routeFailure } = reduceAllocation(previous, event, timers);
    if (this.requiresSandboxV1() && previous.kind === 'stopped' && state.kind === 'creating') {
      this.ctx.storage.kv.put(
        COMPUTE_ADMISSION_CHECK_KEY,
        event.at + COMPUTE_ADMISSION_INTERVAL_MS
      );
    }
    if (state.kind !== 'connected' || state.connectionId !== previous.connectionId)
      this.workspaceSnapshotCapturePending?.abort();
    if (
      state.kind === 'creating' &&
      state.allocationId !== null &&
      state.allocationId !== previous.allocationId &&
      this.providerPin !== null &&
      PROVIDER_DESCRIPTORS[this.providerPin.provider].uniqueAllocationName
    ) {
      // Vercel retains stopped names. Pin a unique physical name before create,
      // so retries and reconstruction address this allocation's exact resource.
      const pin = {
        ...this.providerPin,
        allocationName: `sbx-${state.allocationId.replaceAll('-', '')}`,
      };
      await this.writeProviderPin(pin);
      this.providerPin = pin;
      this.provider = this.createProviderAdapter(pin);
    }
    await this.writeAllocation(state, previous);
    // A confirmed stop leaves the provider's disk retained. Schedule its release
    // now: every stop path ends here, so this is the one place that observes it.
    // The release is cleanup, so a failure here must not fail the transition.
    if (state.kind === 'stopped') {
      await this.scheduleRetainedWorkspaceRelease(state).catch(error => {
        logControlDiagnostic(
          'retained_workspace_release_schedule_failed',
          {
            sandboxId: this.sandboxId,
            errorName: error instanceof Error ? error.name : 'unknown',
          },
          'warn'
        );
      });
    }
    if (
      previous.kind !== state.kind ||
      previous.stopAttempt !== state.stopAttempt ||
      (previous.unconfirmedProviderRef === null) !== (state.unconfirmedProviderRef === null)
    ) {
      logControlDiagnostic('allocation_transition', {
        allocationName: this.providerPin?.allocationName ?? this.sandboxId,
        event: event.type,
        origin: event.type === 'socket-closed' ? event.origin : undefined,
        from: previous.kind,
        to: state.kind,
        fromAllocationId: previous.allocationId,
        toAllocationId: state.allocationId,
        stopAttempt: state.stopAttempt,
        stopReason: stopReason ?? 'none',
        routeFailure: routeFailure ?? 'none',
        unconfirmedProviderRef: state.unconfirmedProviderRef !== null,
      });
    }
    await this.armAlarm(state);
    // Fail the routes before the stopped sweep: a failed route has no attempt
    // time left, so nothing else retries a create that just spent its budget.
    if (routeFailure !== undefined) {
      if (event.type === 'create-failed' && event.launchFailure !== undefined) {
        logControlDiagnostic(
          'native_startup_exhausted',
          {
            sandboxId: this.sandboxId,
            allocationId: event.allocationId,
            attempt: previous.createAttempt,
            reason: event.launchFailure,
          },
          'error'
        );
      }
      await this.failPreparingRoutesNow(
        routeFailure,
        event.type === 'provider-failed' ? 'provider_failed' : 'create_exhausted'
      );
    }
    await this.applyRouteEffects(previous, state, event, stopReason);
    for (const effect of effects) {
      await this.runEffect(effect, state);
    }
    return state;
  }

  /**
   * Fails every preparing route with one reason, from inside the serialized
   * queue: the create attempt budget is spent, so the session DO must learn
   * that now, not at the routes' attempt deadline. Same mechanism as
   * `failCreationRoutes` for a permanent create failure.
   */
  private async failPreparingRoutesNow(
    reason: ControlPlaneFailureReason,
    stage: string
  ): Promise<void> {
    const state = await this.readAllocation();
    for (const route of await listRoutes(this.db)) {
      if (route.state === 'preparing') {
        await failCurrentAttempt(
          this.routeContext(state),
          route.sessionId,
          route.attemptId,
          reason,
          stage
        );
      }
    }
  }

  /**
   * One bound for a credential grant issuance (init and re-issue). A hung token
   * service must not hold this DO's serial queue for the preparation window; a
   * timeout is an issuance failure (`workspace_setup_failed`), not a hang. Reuses
   * the 30 s provider-stop bound, which already bounds provider policy work.
   */
  private grantIssueTimeoutMs(): number {
    return this.sandboxTimers().providerStopAttemptMs;
  }

  /** Bounds one member's scope backing renewal; the Session DO bounds the total. */
  private scopeBackingTokenMs(): number {
    return this.sandboxTimers().scopeBackingTokenMs;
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
  private async requireOrganizationMembership(source: ControlPlaneCredentialSource): Promise<void> {
    const organizationId = source.orgId;
    if (organizationId === undefined) return;
    const timers = this.sandboxTimers();
    for (let attempt = 1; ; attempt += 1) {
      let member: boolean;
      try {
        member = await withTimeout(
          this.organizationMembershipFor(source.userId, organizationId),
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

  /** Route transitions need storage, the bound socket and the bounded notify. */
  private routeContext(state: AllocationState): RouteContext {
    return {
      db: this.db,
      acceptedHandles: this.ctx.storage.kv,
      now: () => Date.now(),
      routePreparationMs: this.sandboxTimers().routePreparationMs,
      sendPrepare: route => this.sendSessionPrepare(state, route),
      releasePreparation: sessionId => {
        const socket = this.boundWrapperSocket(state);
        if (socket !== null) this.trySendFrame(socket, { type: 'session.release', sessionId });
      },
      notify: async (sessionId, update) => {
        this.notifications.enqueue(sessionId, {
          kind: 'route',
          payload:
            update.state === 'workspace-preparation-settled'
              ? update
              : await this.withContainer(update, state),
        });
      },
      issueGrant: (spec, source, environment, diagnostic) =>
        withTimeout(
          this.issueRouteGrant(spec, source, environment, diagnostic),
          this.grantIssueTimeoutMs(),
          'Credential grant issuance timed out',
          diagnostic?.markTimeout
        ),
      applyPolicy: candidate =>
        candidate === undefined
          ? this.refreshVercelNetworkPolicy()
          : this.applyCandidateGrantPolicy(candidate),
      publishGrant: route => this.publishRouteGrant(route),
      announceRestart: (route, lostAttemptId) => {
        // The stop epoch as of publishing the attempt: the read starts before any later Stop.
        const stopEpoch = this.readWorkspaceStop().then(stop => stop.epoch);
        const announcement = this.announceRestartedAttempt(
          route,
          lostAttemptId,
          state,
          stopEpoch
        ).finally(() => this.attemptAnnouncements.delete(route.attemptId));
        this.attemptAnnouncements.set(route.attemptId, announcement);
        this.ctx.waitUntil(announcement);
      },
    };
  }

  private async runPrepare(
    spec: ControlPlaneRouteSpec,
    source: ControlPlaneCredentialSource,
    sandboxSelection?: ControlPlaneSandboxSelection,
    environment?: SessionEnvironmentReference,
    intent?: { stopEpoch?: number; intentAt?: number; profileId?: string }
  ): Promise<ControlPlaneRouteView> {
    // Stale preparation (work created before the Stop) must not revive the sandbox.
    const stop = await this.readWorkspaceStop();
    if (!this.workspaceMutable() || this.workspaceStopFlight !== null)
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
    // Sandbox owner admission (B3 review 5): the first prepare names the owner;
    // a later prepare for a different owner is rejected, not silently accepted.
    await this.initializeOwner(source.userId);
    // A started release owns the retained disk. Fail before a route or a create
    // attempt exists, so the caller gets the retryable pending-disk reason
    // instead of a create failure that spends its attempt budget.
    if (this.retainedWorkspaceRelease()?.startedAt !== undefined) {
      logControlDiagnostic('route_prepare_refused', {
        sessionId: spec.sessionId,
        attemptId: spec.attemptId,
        reason: 'disk_recovery_pending',
      });
      return { state: 'failed', attemptId: spec.attemptId, reason: 'disk_recovery_pending' };
    }
    let state = await this.readAllocation();
    if (state.kind === 'connected' || state.kind === 'disconnected')
      this.fenceWorkspaceSnapshot('preparation', spec.sessionId);
    // A sandbox_v1 attachment never re-decides the workspace's admitted
    // placement. The chat's selection is merged only to detect a conflict.
    const workspace = this.workspaceSpec();
    const workspaceOwned = isSandboxV1Workspace(workspace);
    if (workspace !== null && workspaceOwned) {
      const prepared =
        workspace.prepareSpecJson === null
          ? null
          : parsePersistedPrepareSpec(workspace.prepareSpecJson);
      if (state.kind !== 'connected' || workspace.desiredState !== 'ready' || prepared === null)
        return { state: 'unknown', stopEpoch: stop.epoch, stopAt: stop.at };
      const endpoint = (url: string) => url.replace(/\.git$/, '');
      const preparedRepositories = workspaceGitUrls(prepared).map(endpoint);
      const sourceRepository = source.repository;
      const sourceUrl =
        sourceRepository?.type === 'github'
          ? `https://github.com/${sourceRepository.repo}`
          : sourceRepository?.url;
      const mismatchedFields = Object.entries({
        workspaceId: source.workspaceId !== workspace.workspaceId,
        scopeId: source.scopeId !== workspace.workspaceId,
        userId: source.userId !== workspace.spec.owner.userId,
        orgId: (source.orgId ?? null) !== workspace.spec.owner.orgId,
        directory: spec.directory !== workspace.spec.directory,
        profileId: (intent?.profileId ?? null) !== workspace.spec.profileId,
        environmentId: (environment?.environmentId ?? null) !== workspace.spec.environmentId,
        environment:
          JSON.stringify(environment ?? null) !== JSON.stringify(workspace.spec.environment),
        repositories:
          JSON.stringify(workspaceGitUrls(spec).map(endpoint)) !==
          JSON.stringify(preparedRepositories),
        roots:
          JSON.stringify(
            spec.roots?.map(root => [root.directory, root.repoFullName, root.branch]) ?? []
          ) !==
          JSON.stringify(
            prepared.roots?.map(root => [root.directory, root.repoFullName, root.branch]) ?? []
          ),
        branch: prepared.branch !== undefined && spec.branch !== prepared.branch,
        sourceRepository:
          sourceUrl !== undefined && !preparedRepositories.includes(endpoint(sourceUrl)),
      }).flatMap(([field, mismatches]) => (mismatches ? [field] : []));
      if (mismatchedFields.length > 0) {
        logControlDiagnostic(
          'sandbox_v1_chat_pin_conflict',
          {
            sandboxId: this.sandboxId,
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
      ? this.mergeWorkspaceEnsure(sandboxSelection)
      : sandboxSelection;
    if (
      PROVIDER_DESCRIPTORS[selection?.provider ?? this.currentProvider()]
        .requiresCustomerCredential &&
      (selection?.byoc ?? this.providerPin?.byoc) === undefined
    ) {
      return { state: 'failed', attemptId: crypto.randomUUID(), reason: 'byoc_credential_missing' };
    }
    // A worktree mid-deletion must never be re-prepared: a send in the Worker's
    // begin->finish window would otherwise start a fresh allocation and recreate
    // the checkout that deleteWorktreeResources just removed (spec §6, Shared
    // Worktrees rule 13). Return the failed view without persisting a route row:
    // a stale failed row would make a later exclusive deletion look shared. Any
    // row from an earlier prepare is removed so no route survives the worktree.
    const deletionJournal = await loadWorktreeDeletionJournal(
      this.ctx.storage,
      source.scopeId ?? spec.sessionId
    );
    if (deletionJournal !== undefined && !deletionJournal.completed) {
      this.notifications.retire(spec.sessionId);
      await deleteRoute(this.db, this.ctx.storage.kv, spec.sessionId);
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
          selection.egressMode === 'allowlist' ||
          selection.egressAudit === true ||
          this.providerPin?.egressAllowlist !== undefined ||
          this.providerPin?.egressAudit === true)
      ) {
        const repository = source.repository;
        const routeSecrets = routeNetworkSecretSnapshot(this.db, {
          env: this.env,
          source,
          sandboxId: this.sandboxId,
          sessionId: spec.sessionId,
          environment,
        });
        const networkSecrets = workspaceOwned
          ? [...(this.workspaceNetworkSecretAuthority()?.grants ?? []), ...routeSecrets]
          : routeSecrets;
        networkSecretHosts = networkSecrets.flatMap(secret => secret.allowedHosts);
        selectedPin = this.pinFromInput(
          selection,
          repository && repository.type !== 'github' ? repository.url : undefined,
          networkSecrets,
          source.allowSubagentSessions
        );
      }
      if (
        state.kind !== 'stopped' &&
        !matchesActiveEgressPolicy({
          stored: this.providerPin,
          selected: selectedPin,
          request: selection,
          env: this.env,
          kiloToken: source.kiloToken,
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
        this.currentProvider() === 'aws-ec2' &&
        Object.values(source.networkSecrets ?? {}).length > 0
      ) {
        const routeSecrets = routeNetworkSecretSnapshot(this.db, {
          env: this.env,
          source,
          sandboxId: this.sandboxId,
          sessionId: spec.sessionId,
          environment,
        });
        const hosts = this.providerPin?.networkSecretHosts ?? [];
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
        this.routeContext(state),
        { ...spec, attemptId },
        attemptId,
        error instanceof NetworkSecretConfigurationError
          ? 'network_secret_configuration_invalid'
          : 'invalid_configuration'
      );
      return routeView(route, state.kind === 'connected');
    }
    // H1: apply the Worker-selected provider pin before the first attempt. The
    // pin is only mutable while stopped; once an allocation exists its provider
    // is fixed and a repeated prepare must not re-decide it.
    if (selectedPin !== undefined && state.kind === 'stopped') {
      const pin = selectedPin;
      await this.writeProviderPin(pin);
      this.providerPin = pin;
      this.provider = this.createProviderAdapter(pin);
    }
    const { route, started } = await ensureRoute(
      this.routeContext(state),
      spec,
      source,
      environment ?? null
    );
    if (route.state !== 'failed') {
      if (started) await this.armAlarm(state);
      if (state.kind === 'stopped') {
        await this.applyEvent({
          type: 'ensure',
          at: Date.now(),
          allocationId: crypto.randomUUID(),
        });
        state = await this.readAllocation();
      }
      // A chat attached to an already live sandbox joins the current Session Sync incarnation
      // now; the `hello` hook only covers the routes that existed when the wrapper connected.
      if (state.kind === 'connected' || state.kind === 'disconnected') {
        const incarnation = this.sessionSyncIncarnation(state);
        if (incarnation !== null) {
          const ownerId = await this.requireOwner();
          if (ownerId !== null) await this.bindSessionLease(ownerId, route.sessionId, incarnation);
        }
      }
    }
    return this.withContainer(
      routeView(route, state.kind === 'connected', sandboxPreparationProgress(state)),
      state
    );
  }

  private async withContainer<T extends ControlPlaneRouteUpdate>(
    view: T,
    state: AllocationState
  ): Promise<T> {
    if (view.state === 'unknown' || state.providerRef === null || state.allocationId === null) {
      return view;
    }
    try {
      const runtime = this.provider.describeRuntime?.(state.providerRef);
      if (runtime === undefined) return view;
      const launch = await readRepositoryLaunch(this.ctx.storage);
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
        ...runtimeHarnessField(await this.allocationRuntimeHarness(state)),
      });
      return container.success ? { ...view, container: container.data } : view;
    } catch {
      logger
        .withFields({ sandboxId: this.sandboxId })
        .warn('Sandbox runtime metadata could not be projected; the route is unaffected');
      return view;
    }
  }

  /** Stores the sandbox owner on first use and rejects a different one. */
  private async initializeOwner(userId: string): Promise<void> {
    const normalized = userId.trim();
    if (normalized.length === 0) throw new Error('Sandbox owner is required');
    const stored = await readStoredOwner(this.ctx.storage);
    if (stored !== null) {
      if (stored !== normalized) throw new Error('Sandbox owner mismatch');
      return;
    }
    await this.ctx.storage.put(OWNER_KEY, normalized);
  }

  private requireOwner(): Promise<string | null> {
    return readStoredOwner(this.ctx.storage);
  }

  private async issueRouteGrant(
    spec: ControlPlaneRouteSpec,
    source: ControlPlaneCredentialSource,
    environment: SessionEnvironmentReference | null,
    diagnostic?: GrantDiagnostic
  ): Promise<RouteGrantIssue> {
    // Every issuance of an organization-attributed grant re-checks that the
    // session owner still belongs to that organization: preparation, a wrapper
    // rebind after a restart and a warm renewal all pass through here.
    await this.requireOrganizationMembership(source);
    const provider = this.currentProvider();
    const allocation = await this.readAllocation();
    diagnostic?.fact({
      provider,
      containment: this.credentialContainmentEnabled() ? 'enabled' : 'disabled',
    });
    const runtimeContract = readRuntimeContract(this.ctx.storage.kv, allocation.allocationId);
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
    const networkSecrets = routeNetworkSecretSnapshot(this.db, {
      env: this.env,
      source,
      sandboxId: this.sandboxId,
      sessionId: spec.sessionId,
      environment,
    });
    const scopes = listScopeGrants(this.db);
    const existing = scopes.find(
      grant => grant.scopeId === scopeId && hasRuntimeCredentialProxy(grant)
    );
    const outboundContainerId = this.outboundContainerIdFor() ?? undefined;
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
        env: this.env,
        source,
        sessionId: spec.sessionId,
        networkSecrets,
        sandboxId: this.sandboxId,
        provider,
        containmentEnabled: this.credentialContainmentEnabled(),
        directory: spec.directory,
        scopeId,
        payload: base,
        leaseMs: this.sandboxTimers().credentialGrantMs,
        ...(environment ? { environment } : {}),
        ...(existing === undefined ? {} : { existing }),
        refreshBacking: existing !== undefined && this.grantNeedsReissue(existing),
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
        member =>
          member.sessionId !== spec.sessionId && member.kiloSessionId !== source.kiloSessionId
      );
      if (incumbents.length > 0) {
        const fence = this.runtimeProxyFenceFor(await this.readAllocation());
        if (fence !== null) {
          const accepted = await listAcceptedHandlesForScopeIncludingExpired(
            this.ctx.storage,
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
    return { grant, spec: this.projectRouteSpec(spec, payload) };
  }

  private publishRouteGrant(route: RouteRecord): void {
    this.db.transaction(tx => {
      if (route.grant !== null) writeScopeGrant(tx, route.grant);
      writeRoute(tx, route);
    });
  }

  private applyCandidateGrantPolicy(candidate: SessionCredentialGrant): Promise<boolean> {
    const now = Date.now();
    return this.refreshVercelNetworkPolicy([
      ...listScopeGrants(this.db).filter(
        grant =>
          hasRuntimeCredentialProxy(grant) &&
          scopeGrantId(grant) !== scopeGrantId(candidate) &&
          grant.expiresAt > now
      ),
      candidate,
    ]);
  }

  private projectRouteSpec(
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
    // never from the input spec (B3 review 4). MCP plaintext is never projected
    // here; the Sandbox DO adds it only to a `session.prepare` frame.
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

  private async captureCommandFailureNote(
    sessionId: string,
    failures: readonly ControlPlaneCommandFailure[] | undefined
  ): Promise<void> {
    if (failures === undefined || failures.length === 0) return;
    const route = await readRoute(this.db, sessionId);
    if (route === null) return;
    const key = `${COMMAND_FAILURE_NOTE_KEY_PREFIX}${sessionId}`;
    const existing = await this.ctx.storage.get<PendingCommandFailureNote>(key);
    // Repeated `session.ready` for the same attempt must not duplicate the note.
    if (existing?.attemptId === route.attemptId) return;
    const note = commandFailureNote(failures);
    if (note.length === 0) return;
    await this.ctx.storage.put(key, {
      attemptId: route.attemptId,
      note,
    } satisfies PendingCommandFailureNote);
    for (const failure of failures) {
      logControlDiagnostic('command_failure_noted', {
        sandboxId: this.sandboxId,
        sessionId,
        kind: failure.kind,
        index: failure.index,
        exitCode: failure.exitCode,
        terminationReason: failure.terminationReason,
        elapsedMs: failure.elapsedMs,
        ...commandFailureDiagnostic(failure),
      });
    }
  }

  private async pendingCommandFailureNote(
    sessionId: string,
    attemptId: string
  ): Promise<string | null> {
    const pending = await this.ctx.storage.get<PendingCommandFailureNote>(
      `${COMMAND_FAILURE_NOTE_KEY_PREFIX}${sessionId}`
    );
    return pending?.attemptId === attemptId ? pending.note : null;
  }

  private async consumeCommandFailureNote(sessionId: string, attemptId: string): Promise<void> {
    const key = `${COMMAND_FAILURE_NOTE_KEY_PREFIX}${sessionId}`;
    const pending = await this.ctx.storage.get<PendingCommandFailureNote>(key);
    if (pending?.attemptId !== attemptId) return;
    await this.ctx.storage.delete(key);
  }

  private async runDeliver(
    payload: ControlPlaneDeliverPayload
  ): Promise<ControlPlaneDeliverResult> {
    if (!this.workspaceMutable() || this.workspaceStopFlight !== null) return 'not_ready';
    const state = await this.readAllocation();
    if (state.kind !== 'connected') return 'not_ready';
    if (this.requiresSandboxV1()) {
      const admission = await this.v1ComputeAdmission();
      if (!admission.ok) return admission.retryable ? 'not_ready' : 'compute_not_entitled';
    }
    let route = await readRoute(this.db, payload.sessionId);
    if (route === null || route.state !== 'ready') return 'not_ready';
    if (payload.allocationId !== undefined && payload.allocationId !== state.allocationId) {
      return 'not_ready';
    }
    const socket = this.boundWrapperSocket(state);
    if (socket === null) return 'not_ready';
    if (route.grant === null || !hasRuntimeCredentialProxy(route.grant)) {
      await onRouteFailed(
        this.routeContext(state),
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
      const maintained = await this.maintainAdoptedScopeHandle(route.grant, state);
      route = { ...route, grant: maintained.grant };
      adopted = maintained.adopted;
    }

    // Credentials half of B3: a due grant is re-issued and `session.credentials`
    // is sent before the prompts. A failed re-issue still delivers on the
    // previous grant while it is valid; a route that was released ends here.
    const grantExpiresAt = route.grant?.expiresAt;
    const renewal = await this.renewRouteGrant(route, state);
    if (renewal.kind !== 'ready') return 'not_ready';
    route = renewal.route;
    // A re-issued grant already offered a fresh MCP credential.
    if (route.grant?.expiresAt === grantExpiresAt) await this.refreshCloudAgentMcp(route, state);

    // One verified-expiry check immediately before the prompts, for adopted
    // handles only. A per-session scope keeps its historical behavior: the
    // expired handle reaches Kilo and the upstream 401 surfaces it.
    if (
      adopted &&
      route.grant !== null &&
      (await this.routeRuntimeProxyExpired(route.grant, payload.sessionId))
    ) {
      await onRouteFailed(
        this.routeContext(state),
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
    if (adopted) await this.ensureRouteCredentialsCurrent(payload.sessionId, state);

    let pendingNote = await this.pendingCommandFailureNote(payload.sessionId, route.attemptId);
    for (const message of payload.messages) {
      this.fenceWorkspaceSnapshot('prompt', payload.sessionId);
      const withNote =
        pendingNote === null ? null : promptWithCommandFailureNote(message, pendingNote);
      const prompt = { ...(withNote ?? message) };
      if (prompt.wakeup !== undefined && this.readAttachment(socket)?.cloudWakeups !== true)
        delete prompt.wakeup;
      const sent = this.trySendFrame(socket, {
        type: 'session.prompt',
        sessionId: payload.sessionId,
        payload: prompt,
      });
      if (!sent) return 'not_ready';
      if (withNote !== null) {
        // Consume only after a prompt carrying the note was handed off.
        await this.consumeCommandFailureNote(payload.sessionId, route.attemptId);
        pendingNote = null;
      }
    }
    await this.touchActivity(Date.now());
    return 'sent';
  }

  private grantNeedsReissue(grant: SessionCredentialGrant): boolean {
    return grant.expiresAt - Date.now() < this.sandboxTimers().credentialGrantReissueBelowMs;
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
  private async renewRouteGrant(route: RouteRecord, state: AllocationState): Promise<RouteRenewal> {
    if (route.grant === null || !this.grantNeedsReissue(route.grant)) {
      return { kind: 'ready', route };
    }
    const { scopeId, expiresAt } = route.grant;
    const outcome = await this.reissueRouteGrant(route, state);
    if (outcome === 'released') return { kind: 'released' };
    if (outcome === 'issued') {
      this.credentialRenewalRetryAt.delete(scopeId);
    } else if (Date.now() >= expiresAt) {
      this.credentialRenewalRetryAt.delete(scopeId);
      await this.failUnrenewableRoute(route.sessionId, state);
      return { kind: 'failed' };
    } else {
      this.credentialRenewalRetryAt.set(
        scopeId,
        Date.now() + this.sandboxTimers().credentialGrantRenewalRetryMs
      );
    }
    return { kind: 'ready', route: (await readRoute(this.db, route.sessionId)) ?? route };
  }

  /** The route's grant expired and could not be re-issued: fail with the real reason. */
  private async failUnrenewableRoute(sessionId: string, state: AllocationState): Promise<void> {
    await onRouteFailed(
      this.routeContext(state),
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
  private async renewDueRouteGrants(state: AllocationState): Promise<void> {
    const routes = await listRoutes(this.db);
    const retries = this.credentialRenewalRetryAt;
    pruneCredentialRenewalRetries(retries, routes);
    const threshold = this.sandboxTimers().credentialGrantReissueBelowMs;
    const expiredScopes = new Set<string>();
    let admission: Awaited<ReturnType<typeof this.v1ComputeAdmission>> | undefined;
    for (const listed of routes) {
      const dueAt = credentialRenewalDueAt(listed, threshold, retries);
      if (dueAt === null || dueAt > Date.now()) continue;
      const route = await readRoute(this.db, listed.sessionId);
      if (route?.state !== 'ready' || route.grant === null) continue;
      const { scopeId, expiresAt } = route.grant;
      if (this.requiresSandboxV1()) {
        admission ??= await this.v1ComputeAdmission();
        if (!admission.ok) {
          if (admission.retryable && Date.now() < expiresAt) {
            retries.set(scopeId, Date.now() + this.sandboxTimers().credentialGrantRenewalRetryMs);
          } else {
            await this.failUnrenewableRoute(route.sessionId, state);
          }
          continue;
        }
      }
      if (expiredScopes.has(scopeId) && Date.now() >= route.grant.expiresAt) {
        await this.failUnrenewableRoute(route.sessionId, state);
      } else if ((await this.renewRouteGrant(route, state)).kind === 'failed') {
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
  private async reissueRouteGrant(
    route: RouteRecord,
    state: AllocationState
  ): Promise<'issued' | 'policy_failed' | 'skipped' | 'failed' | 'released'> {
    const source = route.credentialSource;
    if (source === null) return 'skipped';
    const socket = this.boundWrapperSocket(state);
    if (socket === null) return 'skipped';
    let issued: RouteGrantIssue;
    try {
      // Bound the token-service round trip so a warm-route `deliver` cannot
      // hang forever; the grant-issue bound is the provider-stop bound.
      issued = await withTimeout(
        this.issueRouteGrant(route.spec, source, route.environment),
        this.grantIssueTimeoutMs(),
        'Credential grant re-issue timed out'
      );
    } catch (error) {
      if (error instanceof OrganizationAccessRevokedError) {
        // The sandbox proved the owner left the organization. Retire the route
        // on the path that proved it, so organization authority ends here
        // instead of continuing on the grant the route already holds.
        await this.retireRoute(route.sessionId);
        return 'released';
      }
      // An unreadable membership read (or any other failure) keeps the retry
      // schedule, because it is not evidence that the grant is still allowed.
      return 'failed';
    }
    const cloudAgentMcp = await this.tryIssueCloudAgentMcpGrant(route);
    if (!(await this.applyCandidateGrantPolicy(issued.grant))) return 'policy_failed';
    const next: RouteRecord = { ...route, grant: issued.grant, spec: issued.spec };
    this.publishRouteGrant(next);
    // Git/alias material is independent of the runtime-proxy handle, so a
    // re-issue still sends the frame even when the handle string did not change.
    // The canonical handoff runs separately in `runDeliver` maintenance.
    const payload = controlPlaneSessionCredentialsPayloadSchema.parse({
      ...sessionCredentialsPayloadFromGrant(
        issued.grant,
        route.sessionId,
        this.gitSigningFor(socket, await this.workspaceGitSigning())
      ),
      ...(cloudAgentMcp ? { cloudAgentMcp } : {}),
    });
    if (this.trySendFrame(socket, { type: 'session.credentials', ...payload })) {
      this.recordCloudAgentMcpSent(next, cloudAgentMcp);
      await this.markRouteCredentialsSent(route.sessionId, issued.grant);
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
  private async maintainAdoptedScopeHandle(
    grant: SessionCredentialGrant,
    state: AllocationState,
    forceRotation = false
  ): Promise<{ grant: SessionCredentialGrant; adopted: boolean }> {
    const proxy = grant.kilo.runtimeProxy;
    if (proxy === undefined || proxy.members.length === 0) return { grant, adopted: false };
    const fence = this.runtimeProxyFenceFor(state);
    if (fence === null || !(await this.isAdoptedScopeAtFence(grant, fence))) {
      return { grant, adopted: false };
    }
    const now = Date.now();
    const scopeKey = scopeGrantId(grant);
    const canonical = await this.selectCanonicalForScope(grant, fence, null);
    const entries = await listAcceptedHandlesForScope(this.ctx.storage, scopeKey, fence, now);

    if (canonical !== null && proxy.members.some(member => member.handle !== canonical.handle)) {
      // Only converge onto a canonical a current member can still serve; a
      // canonical whose issuer left the scope is left to the members that hold
      // it, as admission already decided for the requestor that could not.
      const converged = canonical.usable ? setAllMemberHandles(grant, canonical.handle) : grant;
      if (converged !== grant && (await this.applyCandidateGrantPolicy(converged))) {
        this.ctx.storage.transactionSync(() => writeScopeGrant(this.db, converged));
        await this.fanoutCanonicalCredentials(converged, state);
        this.logScopeHandleMaintenance(grant.scopeId, 'converged');
        return { grant: converged, adopted: true };
      }
    }

    const nearExpiry =
      canonical !== null &&
      canonical.exp - now < this.sandboxTimers().credentialGrantReissueBelowMs;
    if (canonical !== null && !nearExpiry && !forceRotation) return { grant, adopted: true };

    const ownerId = await this.requireOwner();
    if (ownerId === null) return { grant, adopted: true };
    const canonicalIssuerSessionId = canonical?.issuerSessionId ?? null;
    const routes = await listRoutes(this.db);
    const members: HandoffMemberState[] = await Promise.all(
      proxy.members.map(async member => {
        const route = routes.find(candidate => candidate.sessionId === member.sessionId);
        const active = isActiveScopeMember(member, route, grant);
        let delegationExpiresAt: number | null = null;
        if (active) {
          const peer = this.sessionPeerFor(ownerId, member.sessionId);
          if (peer !== null) {
            try {
              delegationExpiresAt = await withTimeout(
                peer.getRuntimeProxyDelegationExpiresAt({
                  sandboxId: this.sandboxId,
                  directory: grant.directory,
                  kiloSessionId: member.kiloSessionId,
                }),
                this.scopeBackingTokenMs(),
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
      this.logScopeHandleMaintenance(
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
      this.logScopeHandleMaintenance(grant.scopeId, 'not_needed');
      return { grant, adopted: true };
    }
    const peer = this.sessionPeerFor(ownerId, candidate.sessionId);
    if (peer === null) {
      this.logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
      return { grant, adopted: true };
    }
    const candidateAttempt = routes.find(
      route => route.sessionId === candidate.sessionId
    )?.attemptId;
    if (candidateAttempt === undefined) {
      this.logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
      return { grant, adopted: true };
    }
    const minted = await this.canonicalHandleMints.direct(peer, fence, candidateAttempt);
    if (minted !== null && 'type' in minted) {
      this.logScopeHandleMaintenance(grant.scopeId, 'runtime_authorization_denied');
      return { grant, adopted: true };
    }
    if (minted === null || minted.exp <= now || minted.issuerSessionId !== candidate.sessionId) {
      this.logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
      return { grant, adopted: true };
    }
    if (canonical !== null && minted.exp <= canonical.exp && !forceRotation) {
      this.logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
      return { grant, adopted: true };
    }
    const mintedClaims = await verifyRuntimeCredentialProxyHandle(
      this.env,
      minted.handle,
      this.ctx
    );
    if (mintedClaims !== null && !runtimeProxyClaimsMatchFence(mintedClaims, fence)) {
      return { grant, adopted: true };
    }
    if (mintedClaims === null || mintedClaims.userId !== ownerId) {
      this.logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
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
      this.logScopeHandleMaintenance(grant.scopeId, 'set_full');
      return { grant, adopted: true };
    }
    if (updated !== grant && !(await this.applyCandidateGrantPolicy(updated))) {
      this.logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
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
    this.ctx.storage.transactionSync(() => {
      const added = addAcceptedHandleSync(
        this.ctx.storage.kv,
        scopeKey,
        entry,
        now,
        exactConnection
      );
      if (added !== 'added' && added !== 'present') {
        committed = false;
        return;
      }
      if (updated !== grant) writeScopeGrant(this.db, updated);
    });
    if (!committed) {
      this.logScopeHandleMaintenance(grant.scopeId, 'set_full');
      return { grant, adopted: true };
    }
    await this.fanoutCanonicalCredentials(updated, state);
    this.logScopeHandleMaintenance(
      updated.scopeId,
      canonical === null ? 'expired_recovered' : 'rotated'
    );
    return { grant: updated, adopted: true };
  }

  private logScopeHandleMaintenance(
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
  private async fanoutCanonicalCredentials(
    grant: SessionCredentialGrant,
    state: AllocationState
  ): Promise<void> {
    if (grant.kilo.runtimeProxy === undefined) return;
    const socket = this.boundWrapperSocket(state);
    if (socket === null) return;
    const gitSigning = this.gitSigningFor(socket, await this.workspaceGitSigning());
    const scopeKey = scopeGrantId(grant);
    for (const route of await listRoutes(this.db)) {
      if (route.state !== 'ready' && route.state !== 'preparing') continue;
      if (route.grant === null || scopeGrantId(route.grant) !== scopeKey) continue;
      const handle = memberHandleForSession(grant, route.sessionId);
      if (handle === null) continue;
      const digest = await digestRuntimeProxyHandle(handle);
      const lastSent = await readLastSentHandleDigest(this.ctx.storage, route.sessionId);
      if (lastSent !== null && constantTimeEqual(lastSent, digest)) continue;
      const sent = this.trySendFrame(socket, {
        type: 'session.credentials',
        ...sessionCredentialsPayloadFromGrant(grant, route.sessionId, gitSigning),
      });
      if (sent && route.state === 'ready') {
        await markLastSentHandle(this.ctx.storage, route.sessionId, digest);
      }
    }
  }

  /** Records the handle a `session.prepare`/`session.credentials` frame carried. */
  private async markRouteCredentialsSent(
    sessionId: string,
    grant: SessionCredentialGrant
  ): Promise<void> {
    const handle = memberHandleForSession(grant, sessionId);
    if (handle === null) return;
    await markLastSentHandle(this.ctx.storage, sessionId, await digestRuntimeProxyHandle(handle));
  }

  /**
   * Reconciliation for an adopted route: send the current canonical when the
   * route's last-sent marker no longer matches its row. It covers a preparing
   * route that missed a fanout (an older wrapper drops credentials frames before
   * it is prepared) and a ready route whose socket was down when a fanout was
   * attempted. A no-op when the strings already agree, so a normal prepare sends
   * nothing extra.
   */
  private async ensureRouteCredentialsCurrent(
    sessionId: string,
    state: AllocationState
  ): Promise<void> {
    const route = await readRoute(this.db, sessionId);
    let grant = route?.grant ?? null;
    if (route === null || grant === null) return;
    const fence = this.runtimeProxyFenceFor(state);
    if (!(await this.isAdoptedScopeAtFence(grant, fence))) return;
    if (this.env.RUNTIME_HANDLE_ISSUER === 'uts' && fence !== null) {
      const entries = await listAcceptedHandlesForScope(
        this.ctx.storage,
        scopeGrantId(grant),
        fence
      );
      if (!entries.some(entry => entry.fence.connectionId === fence.connectionId)) {
        const maintained = await this.maintainAdoptedScopeHandle(grant, state, true);
        if (maintained.grant === grant) return;
        grant = maintained.grant;
      }
    }
    const handle = memberHandleForSession(grant, sessionId);
    if (handle === null) return;
    const digest = await digestRuntimeProxyHandle(handle);
    const lastSent = await readLastSentHandleDigest(this.ctx.storage, sessionId);
    if (lastSent !== null && constantTimeEqual(lastSent, digest)) return;
    const socket = this.boundWrapperSocket(state);
    if (socket === null) return;
    if (
      this.trySendFrame(socket, {
        type: 'session.credentials',
        ...sessionCredentialsPayloadFromGrant(
          grant,
          sessionId,
          this.gitSigningFor(socket, await this.workspaceGitSigning())
        ),
      })
    ) {
      await markLastSentHandle(this.ctx.storage, sessionId, digest);
    }
  }

  /** Whether this route's runtime-proxy handle has verifiably expired. */
  private async routeRuntimeProxyExpired(
    grant: SessionCredentialGrant,
    sessionId: string
  ): Promise<boolean> {
    const handle = memberHandleForSession(grant, sessionId);
    if (handle === null) return false;
    const expiresAt = await verifyRuntimeCredentialProxyHandleExpiresAt(this.env, handle, this.ctx);
    return expiresAt !== null && expiresAt <= Date.now();
  }

  /**
   * The one owner of "is this scope adopted?": a worktree proxy scope with at
   * least one accepted entry under `fence`, including an expired-but-still-stored
   * entry (the adoption marker). Existing allocations retain per-session handles,
   * even when a newer wrapper reconnects or their last scope member leaves.
   */
  private async isAdoptedScopeAtFence(
    grant: SessionCredentialGrant,
    fence: ControlRuntimeCredentialProxyFence | null
  ): Promise<boolean> {
    if (
      fence === null ||
      readRuntimeContract(this.ctx.storage.kv, fence.allocationId) !== 'worktree'
    )
      return false;
    const marker = await hasAcceptedScopeHandle(this.ctx.storage, scopeGrantId(grant), fence);
    return isAdoptableWorktreeScope({ grant, acceptedMarker: marker });
  }

  /** The managed outbound container id for the current provider/allocation. */
  private outboundContainerIdFor(): string | null {
    // The container is the containment boundary. When containment is off there
    // is no proxy container to name, and the environment may not even bind the
    // containment namespaces (the e2e Worker strips them).
    if (!this.credentialContainmentEnabled()) return null;
    const provider = this.currentProvider();
    const { retired, credentialTransport } = PROVIDER_DESCRIPTORS[provider];
    if (retired) return null;
    if (credentialTransport !== 'outbound-proxy') return this.sandboxId;
    return (
      getManagedOutboundContainerId(provider, this.env, {
        logicalSandboxId: this.sandboxId,
        physicalSandboxId: this.sandboxId,
      }) ?? null
    );
  }

  /** Saved requirements remain authoritative until the old allocation stops. */
  private credentialContainmentEnabled(): boolean {
    const containment = this.resolvedContainment();
    return containment.kilocode || containment.github;
  }

  /**
   * The one resolved containment requirement for this sandbox: the
   * Worker-selected per-requirement value, else the environment default. Every
   * consumer (grants and the provider create intent) reads this, so the physical
   * container class and the grant can never disagree.
   */
  private resolvedContainment(): CredentialContainmentRequirements {
    return this.providerPin?.containment ?? getWorktreeCredentialContainment();
  }

  private matchesContainment(required: CredentialContainmentRequirements): boolean {
    const stored = this.resolvedContainment();
    return (
      stored.kilocode === required.kilocode &&
      stored.github === required.github &&
      stored.worktreeScoped === (required.worktreeScoped ?? true)
    );
  }

  private async activeGrants(now: number): Promise<SessionCredentialGrant[]> {
    return listScopeGrants(this.db).filter(
      grant => hasRuntimeCredentialProxy(grant) && grant.expiresAt > now
    );
  }

  /**
   * Rebuilds the Vercel network policy from the stored grants (or a caller's
   * candidate set) through the provider's contained-credential hook. Runs inside
   * the operation queue and does not stop the sandbox: it returns `false` on
   * failure so callers can decide (retry vs. fail closed). Transient failures
   * keep the route alive so a later send can retry (N2). A live Vercel sandbox
   * whose adapter lacks the hook cannot apply the policy, so it fails closed
   * exactly like a throwing hook.
   */
  private async refreshVercelNetworkPolicy(
    grantsOverride?: readonly SessionCredentialGrant[]
  ): Promise<boolean> {
    if (PROVIDER_DESCRIPTORS[this.currentProvider()].credentialTransport !== 'network-policy')
      return true;
    try {
      const state = await this.readAllocation();
      const providerRef = state.providerRef;
      const provider = this.provider;
      if (state.kind === 'stopping' || state.kind === 'stopped') return true;
      if (providerRef === null) return true;
      if (!provider.applyContainedCredentials) return false;
      const grants = grantsOverride ?? (await this.activeGrants(Date.now()));
      await withTimeout(
        provider.applyContainedCredentials(providerRef, grants),
        this.sandboxTimers().providerStopAttemptMs,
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
  private refusedPolicyStopReason(): 'sandbox_lost' | 'network_policy_failed' {
    return this.providerPin?.egressAllowlist === undefined
      ? 'sandbox_lost'
      : 'network_policy_failed';
  }

  /**
   * Fail-closed revocation path: if the released session's alias cannot be
   * removed from the provider policy, stop the sandbox.
   */
  private async applyVercelNetworkPolicyOrStop(): Promise<void> {
    if (await this.refreshVercelNetworkPolicy()) return;
    const state = await this.readAllocation();
    if (state.kind === 'stopped' || state.kind === 'stopping') return;
    const reason = this.refusedPolicyStopReason();
    await this.applyEvent({ type: 'stop-requested', at: Date.now(), reason });
  }

  private async dispatchToWrapper(
    frame: ControlPlaneWrapperFrame,
    expectedAllocationId?: string
  ): Promise<ControlPlaneDispatchResult> {
    if (
      !this.workspaceMutable() ||
      (this.workspaceStopFlight !== null && frame.type !== 'session.abort')
    )
      return 'not_connected';
    const state = await this.readAllocation();
    if (expectedAllocationId !== undefined && state.allocationId !== expectedAllocationId)
      return 'not_connected';
    const socket = this.boundWrapperSocket(state);
    if (socket === null) return 'not_connected';
    this.fenceWorkspaceSnapshot(
      frame.type === 'session.answer' ? 'answer' : 'abort',
      'sessionId' in frame ? frame.sessionId : undefined
    );
    if (frame.type === 'session.answer') await this.touchActivity(Date.now());
    return this.trySendFrame(socket, frame) ? 'sent' : 'not_connected';
  }

  /**
   * Delivery is sandbox activity (spec §6 "Activity"): move the idle clock and
   * re-arm the alarm. The allocation reducer still owns every transition; this
   * only refreshes the activity data it reads.
   */
  private async touchActivity(at: number): Promise<void> {
    const state = await this.readAllocation();
    if (state.kind !== 'connected') return;
    const next: AllocationState = { ...state, lastActivityAt: at };
    await this.writeAllocation(next, state);
    await this.armAlarm(next);
  }

  private async touchWorkspaceActivity(allocationId: string | null): Promise<void> {
    await this.touchActivity(Date.now());
    if (this.requiresSandboxV1() && this.currentProvider() === 'cloudflare-containers')
      this.ctx.waitUntil(this.runLease(allocationId));
  }

  private async applyRouteEffects(
    previous: AllocationState,
    next: AllocationState,
    event: AllocationEvent,
    stopReason: ControlPlaneFailureReason | undefined
  ): Promise<void> {
    if (previous.allocationId !== null && previous.allocationId !== next.allocationId) {
      this.db.transaction(tx => retireScopeGrants(tx, this.ctx.storage.kv));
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
          this.routeContext(next),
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
        this.ctx.storage.transactionSync(() => {
          retireAcceptedHandlesSync(this.ctx.storage.kv);
          for (const grant of listScopeGrants(this.db)) {
            const cleared = clearRuntimeProxyMembers(grant);
            if (cleared !== grant) writeScopeGrant(this.db, cleared);
          }
        });
      }
      for (const route of await listRoutes(this.db)) {
        if (route.state !== 'preparing' || route.grant !== null) continue;
        if (route.credentialSource === null) continue;
        try {
          const issued = await withTimeout(
            this.issueRouteGrant(route.spec, route.credentialSource, route.environment),
            this.grantIssueTimeoutMs(),
            'Credential binding timed out'
          );
          if (!(await this.applyCandidateGrantPolicy(issued.grant)))
            throw new Error('Credential policy unavailable');
          this.publishRouteGrant({ ...route, ...issued });
        } catch (error) {
          const failure = grantIssueFailure(error, 'runtime_proxy_bind_failed');
          await failCurrentAttempt(
            this.routeContext(next),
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
      await this.ensureSessionSyncLeases(next);
      await onWrapperConnected(this.routeContext(next), restarted);
      if (
        this.env.RUNTIME_HANDLE_ISSUER === 'uts' &&
        !restarted &&
        previous.connectionId !== null &&
        next.connectionId !== null &&
        previous.connectionId !== next.connectionId
      ) {
        this.ctx.storage.kv.put<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY, {
          connectionId: next.connectionId,
          at: Date.now(),
        });
        this.launchReadyRuntimeRefresh(next);
        await this.armAlarm(next);
      }
      return;
    }
    if (previous.kind === 'connected' && next.kind === 'disconnected') {
      await notifyReadyRoutes(this.routeContext(next));
      return;
    }
    if (
      event.type === 'startup-failed' &&
      previous.kind !== 'stopping' &&
      next.kind === 'stopping'
    ) {
      const reason = STARTUP_FAILURES[event.code].reason;
      if (reason !== null) {
        for (const route of await listRoutes(this.db)) {
          if (route.state === 'preparing')
            await failCurrentAttempt(
              this.routeContext(next),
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
          this.routeContext(next),
          stopReason,
          event.type === 'stop-requested' ? event.billingFailure : undefined
        );
        // The sandbox is already stopping; refresh best-effort.
        await this.refreshVercelNetworkPolicy();
      }
      return;
    }
    if (previous.kind !== 'stopped' && next.kind === 'stopped') {
      await this.onAllocationStopped(previous, next);
    }
  }

  private async onAllocationStopped(
    previous: AllocationState,
    next: AllocationState
  ): Promise<void> {
    const pin = this.providerPin;
    if (pin?.containment && (!pin.containment.kilocode || !pin.containment.github)) {
      const upgraded = { ...pin, containment: getWorktreeCredentialContainment() };
      await this.writeProviderPin(upgraded);
      this.providerPin = upgraded;
      this.provider = this.createProviderAdapter(upgraded);
    }
    const ctx = this.routeContext(next);
    this.db.transaction(tx => retireScopeGrants(tx, this.ctx.storage.kv));
    // `create-failed` with no retry, a confirmed stop and `provider-gone` can
    // all reach `stopped` without arming an alarm, so sweep expired routes now.
    await failExpiredRoutes(ctx);
    if (next.unconfirmedProviderRef !== null) {
      const disk = pendingWorkspaceRestore(this.db, previous.allocationId);
      if (disk?.restore.retryAfterStop) {
        await this.failWorkspaceRestoreRoutes(next, disk, 'transient');
      }
    }
    if (previous.kind !== 'stopping') {
      // A direct `provider-gone` keeps ready routes; they lose the sandbox.
      await stopAllocationRoutes(ctx, 'sandbox_lost');
    }
    // A preparing route with attempt time left keeps its deadline across the
    // reallocation (spec §6).
    const retry = await routeRetryAllowed(ctx);
    const routes = await listRoutes(this.db);
    logControlDiagnostic('allocation_stopped', {
      allocationName: this.providerPin?.allocationName ?? this.sandboxId,
      from: previous.kind,
      unconfirmedProviderRef: next.unconfirmedProviderRef !== null,
      reallocate: retry,
      preparingRoutes: routes.filter(route => route.state === 'preparing').length,
      readyRoutes: routes.filter(route => route.state === 'ready').length,
      otherRoutes: routes.filter(route => route.state !== 'preparing' && route.state !== 'ready')
        .length,
    });
    if (retry && !this.createInFlight) {
      await this.applyEvent({ type: 'ensure', at: ctx.now(), allocationId: crypto.randomUUID() });
    } else {
      await this.armAlarm(next);
    }
  }

  private forwardEvents(
    frame: Extract<ControlPlaneWrapperFrame, { type: 'session.events' }>,
    current: boolean
  ): void {
    if (!current) return;
    for (const event of frame.events) {
      if (event.type !== 'error' || event.properties.fatal !== false) continue;
      const reason = gitLabReviewRecoveryWarningSchema.safeParse(
        event.properties.gitLabReviewRecoveryWarning
      );
      if (reason.success) {
        const provider = reviewPublicationRecoveryProviderSchema.safeParse(
          event.properties.reviewPublicationRecoveryProvider
        );
        logger
          .withFields({
            event: `code_review_${provider.success ? provider.data : 'gitlab'}_publication_recovery_warning`,
            reason: reason.data,
          })
          .warn('Review publication recovery warning');
      }
    }
    const events = frame.events.filter(event => {
      if (event.type !== CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT) return true;
      this.logReviewPublicationResult(frame.sessionId, event.properties);
      return false;
    });
    if (events.length === 0) return;
    this.notifications.enqueue(frame.sessionId, {
      kind: 'events',
      payload: { events },
    });
  }

  /**
   * Logs one GitHub code-review publication decision. The wrapper's event is
   * telemetry only: it is dropped before forwarding, so a review session never
   * shows it, and its strict schema keeps free text and identifiers out. A
   * rejected payload logs its own stable event, never the payload or reason.
   */
  private logReviewPublicationResult(sessionId: string, properties: Record<string, unknown>): void {
    const result = codeReviewPublicationResultSchema.safeParse(properties);
    if (!result.success) {
      logger
        .withFields({
          event: 'code_review_github_publication_result_invalid',
          sessionId,
        })
        .warn('GitHub review publication result rejected');
      return;
    }
    const fields = {
      event: 'code_review_github_publication_result',
      sessionId,
      signal: result.data.signal,
      recovery: result.data.recovery,
      ...(result.data.errorCode === undefined ? {} : { errorCode: result.data.errorCode }),
    };
    if (result.data.signal === 'verified') {
      logger.withFields(fields).info('GitHub review publication verified');
    } else {
      logger.withFields(fields).warn('GitHub review publication not verified');
    }
  }

  private fenceWorkspaceSnapshot(reason = 'mutation', sessionId?: string): void {
    this.workspaceSnapshotCapturePending?.abort();
    fenceWorkspaceSnapshot(this.db, reason, sessionId);
  }

  private forwardOutcome(
    frame: Extract<ControlPlaneWrapperFrame, { type: 'session.outcome' }>,
    current: boolean
  ): void {
    if (!current) return;
    const { type: _type, ...outcome } = frame;
    this.notifications.enqueue(outcome.sessionId, { kind: 'outcome', payload: outcome });
  }

  /**
   * Decrypts the DO-private credential-source `mcpServers` snapshot immediately
   * before an authenticated `session.prepare` frame. The plaintext never touches
   * a persisted route row. A missing key, invalid envelope or over-limit payload
   * throws so the fenced attempt fails fast (`workspace_setup_failed`) instead of
   * sending a frame the wrapper would drop while the route waits out its
   * preparation timeout.
   */
  private materializeRouteMcp(
    route: RouteRecord,
    privateKey: string | undefined
  ): ControlPlaneRouteSpec['mcp'] {
    const encrypted = route.credentialSource?.mcpServers;
    if (encrypted === undefined || Object.keys(encrypted).length === 0) return undefined;
    const servers = z.record(z.string().min(1).max(100), MCPServerConfigSchema).parse(encrypted);
    let materialized: Record<string, CliMcpServer>;
    try {
      materialized = materializeMcpServers(servers, privateKey);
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

  private sendSessionPrepare(state: AllocationState, route: RouteRecord): void {
    if (snapshotRestorePending(this.db, state.allocationId)) return;
    if (state.allocationId !== null && this.launchInFlightAllocationId === state.allocationId)
      return;
    const socket = this.boundWrapperSocket(state);
    if (socket === null) return;
    // A route without a grant never reaches `preparing` (issuance failure marks
    // it `failed`), so never send a spec that could carry raw issuer material.
    if (route.grant === null) return;
    if (!hasRuntimeCredentialProxy(route.grant)) {
      this.ctx.waitUntil(
        this.failPrepareAttempt(
          route.sessionId,
          route.attemptId,
          'credential_upgrade_required',
          'credential_upgrade_required'
        ).catch(() => {
          logger
            .withFields({
              sandboxId: this.sandboxId,
              sessionId: route.sessionId,
              attemptId: route.attemptId,
            })
            .warn('Could not persist credential upgrade failure');
        })
      );
      return;
    }
    // Minting calls the Session DO and must stay outside this serial queue.
    this.ctx.waitUntil(this.sendSessionPrepareWithRuntimeProxy(route.sessionId, route.attemptId));
  }

  /** Whether the bound wrapper advertised that it redacts named secret keys. */
  private wrapperRedactsNamedSecrets(socket: WebSocket): boolean {
    return this.readAttachment(socket)?.redactsNamedSecrets === true;
  }

  private wrapperInstallsSkillsSh(socket: WebSocket): boolean {
    return this.readAttachment(socket)?.installsSkillsSh === true;
  }

  /** Whether the bound wrapper builds the personal commit-signing Git environment. */
  private wrapperSupportsGitSigning(socket: WebSocket): boolean {
    return this.readAttachment(socket)?.supportsGitSigning === true;
  }

  /**
   * The workspace's signing identity, or null. Every live route must hold a
   * grant whose managed roots agree on one personal identity: the runtime, HOME
   * and Git configuration are shared, so a partial or mixed workspace signs
   * nothing. The facade URL is the same value the shim posts to.
   */
  private async workspaceGitSigning(): Promise<ControlPlaneGitSigning | null> {
    const signUrl = gitCommitSigningFacadeUrl(this.env.WORKER_URL);
    if (signUrl === null) return null;
    const grants = (await listRoutes(this.db))
      .filter(route => route.state !== 'failed' && route.grant !== null)
      .map(route => route.grant as SessionCredentialGrant);
    const signing = unanimousWorkspaceGitSigning(grants);
    return signing === null
      ? null
      : { publicKey: signing.publicKey, email: signing.email, signUrl };
  }

  /**
   * The signing projection for one frame: only a wrapper that advertised the
   * capability receives it, so an older strict-schema wrapper never sees a
   * field it would reject.
   */
  private gitSigningFor(
    socket: WebSocket,
    signing: ControlPlaneGitSigning | null
  ): ControlPlaneGitSigning | undefined {
    return signing !== null && this.wrapperSupportsGitSigning(socket) ? signing : undefined;
  }

  private wrapperAcceptsWorkspaceConfiguration(socket: WebSocket): boolean {
    return this.readAttachment(socket)?.workspaceConfiguration === true;
  }

  /**
   * A failure throws rather than sending a frame the wrapper would drop while the
   * route waits out its preparation deadline.
   */
  private materializePrepareFrame(
    route: RouteRecord,
    socket: WebSocket,
    privateKey: string | undefined
  ): MaterializedPrepareFrame {
    if (
      route.spec.runtimeSkills?.some(skill => 'source' in skill) &&
      !this.wrapperInstallsSkillsSh(socket)
    ) {
      throw new PrepareFrameMaterializationError('wrapper_skills_sh_unsupported');
    }
    const attachment = this.readAttachment(socket);
    const snapshotFrame = workspaceSnapshotFrame(this.db, route, attachment);
    const wireSpec: ControlPlaneRouteSpec = {
      ...runtimeSpecForContract(
        route.spec,
        readRuntimeContract(this.ctx.storage.kv, attachment?.allocationId ?? null)
      ),
      ...snapshotFrame,
    };
    const wakeup = this.wakeupEligibility(route, socket);
    if (wakeup) wireSpec.cloudWakeup = wakeup;
    else {
      delete wireSpec.cloudWakeup;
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
    // A restored workspace tail runs no commands, so the frame carries none. A
    // non-tail start sends the environment build boundary and start list.
    if (snapshotFrame.workspaceSnapshot !== undefined) {
      delete wireSpec.setupCommands;
      delete wireSpec.startCommands;
      delete wireSpec.environmentSetupCommandCount;
    }
    const encryptedSecrets = route.credentialSource?.encryptedSecrets;
    try {
      const frameEnv = buildFrameEnv({
        specEnv: route.spec.env,
        encryptedSecrets,
        privateKey,
      });
      // Fail closed only when a secret value would actually reach the frame and
      // the wrapper cannot redact it by name; a snapshot whose keys are all
      // restored or dropped sends nothing and needs no redaction.
      if (frameEnv.secretEnvKeys.length > 0 && !this.wrapperRedactsNamedSecrets(socket)) {
        throw new PrepareFrameMaterializationError('wrapper_redaction_unsupported');
      }
      if (frameEnv.secretEnvKeys.length > 0) {
        logger
          .withFields({
            sandboxId: this.sandboxId,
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
      if (!this.wrapperAcceptsWorkspaceConfiguration(socket)) {
        const mcp = this.materializeRouteMcp(route, privateKey);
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
        workspace: workspaceConfigFromSpec(frameSpec, this.materializeRouteMcp(route, privateKey)),
      };
    } catch (error) {
      if (error instanceof PrepareFrameMaterializationError) throw error;
      // Preserve the sanitized, bounded MCP reason for diagnosis.
      if (error instanceof McpAttachValidationError) {
        logger
          .withFields({
            sandboxId: this.sandboxId,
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

  /** One sanitized failure line: stage, error class and secret count only. */
  private logPrepareFrameMaterializationFailure(route: RouteRecord, error: unknown): void {
    const encrypted = route.credentialSource?.encryptedSecrets;
    logger
      .withFields({
        sandboxId: this.sandboxId,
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

  private prepareCredentials(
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
  private async sendSessionPrepareWithRuntimeProxy(
    sessionId: string,
    attemptId: string
  ): Promise<void> {
    try {
      const route = await readRoute(this.db, sessionId);
      if (!isCurrentPreparingAttempt(route, attemptId)) return;
      if (route.grant === null || route.grant.kilo.runtimeProxy === undefined) return;
      // One owner per sandbox (B3 review 5), stored on first prepare/registration;
      // the Session DO name is `ownerId:sessionId`.
      const ownerId = await this.requireOwner();
      const peer = ownerId === null ? null : this.sessionPeerFor(ownerId, sessionId);
      const fence = this.runtimeProxyFenceFor(await this.readAllocation());

      if (fence !== null && (await this.isAdoptedScopeAtFence(route.grant, fence))) {
        const outcome = await this.sendSessionPrepareWithAdoptedScope({
          route,
          sessionId,
          attemptId,
          ownerId,
          peer,
          fence,
        });
        if (outcome === 'done') return;
      }

      await this.sendSessionPrepareWithPerSessionHandle({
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
        .withFields({ sandboxId: this.sandboxId, sessionId, attemptId, ...errorLogFields(error) })
        .warn('session.prepare dispatch failed');
      try {
        await this.failPrepareAttempt(sessionId, attemptId);
      } catch {
        // Best effort only.
      }
    }
  }

  private launchReadyRuntimeRefresh(state: AllocationState): void {
    if (this.env.RUNTIME_HANDLE_ISSUER !== 'uts' || state.kind !== 'connected') return;
    const pending = this.ctx.storage.kv.get<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY);
    if (
      pending === undefined ||
      pending.connectionId !== state.connectionId ||
      pending.at > Date.now() ||
      this.readyRuntimeRetryFlight === pending.connectionId
    )
      return;
    this.readyRuntimeRetryFlight = pending.connectionId;
    this.ctx.waitUntil(
      (async () => {
        let routes = pending.routes ?? [];
        try {
          routes = await this.refreshReadyRuntimeHandles(state, pending.routes);
        } finally {
          await this.enqueue(async () => {
            if (this.readyRuntimeRetryFlight === pending.connectionId)
              this.readyRuntimeRetryFlight = null;
            const current = await this.readAllocation();
            if (current.connectionId !== pending.connectionId) return;
            if (routes.length === 0) {
              this.ctx.storage.kv.delete(READY_RUNTIME_RETRY_KEY);
            } else {
              const at = routes.reduce(
                (next, route) => Math.min(next, route.deadline),
                Date.now() + READY_RUNTIME_RETRY_MS
              );
              this.ctx.storage.kv.put<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY, {
                connectionId: pending.connectionId,
                at,
                routes,
              });
            }
            await this.armAlarm(current);
          });
        }
      })().catch(() => undefined)
    );
  }

  private async refreshReadyRuntimeHandles(
    state: AllocationState,
    retry?: ReadyRuntimeRetryRoute[]
  ): Promise<ReadyRuntimeRetryRoute[]> {
    const fence = this.runtimeProxyFenceFor(state);
    if (fence === null) return [];
    const ownerId = await this.requireOwner();
    if (ownerId === null) return [];
    const nextRetry: ReadyRuntimeRetryRoute[] = [];
    const deadlines = retry && new Map(retry.map(route => [route.sessionId, route.deadline]));
    for (const route of await listRoutes(this.db)) {
      const grant = route.grant;
      if (route.state !== 'ready' || grant?.kilo.runtimeProxy === undefined) continue;
      if (deadlines && !deadlines.has(route.sessionId)) continue;
      const shared = await this.enqueue(async () => {
        const current = await this.readAllocation();
        if (current.kind !== 'connected' || current.connectionId !== fence.connectionId)
          return true;
        if (!(await this.isAdoptedScopeAtFence(grant, fence))) return false;
        await this.ensureRouteCredentialsCurrent(route.sessionId, current).catch(() => undefined);
        return true;
      });
      if (shared) continue;
      const oldHandle = memberHandleForSession(grant, route.sessionId);
      if (oldHandle === null) continue;
      const originalDeadline =
        deadlines?.get(route.sessionId) ?? persistedHandleDeadline(oldHandle);
      if (originalDeadline === null || originalDeadline <= Date.now()) continue;
      const retryRoute = { sessionId: route.sessionId, deadline: originalDeadline };
      const peer = this.sessionPeerFor(ownerId, route.sessionId);
      const handle =
        peer === null ? null : await this.mintRuntimeProxyGrant(peer, fence, route.attemptId);
      if (handle === null) {
        nextRetry.push(retryRoute);
        continue;
      }
      if (typeof handle !== 'string') continue;
      const deadline = persistedHandleDeadline(handle);
      if (deadline === null || deadline > originalDeadline || deadline <= Date.now()) continue;
      try {
        await this.bindRuntimeCredentialProxyHandle({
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
      const sent = await this.enqueue(async () => {
        const current = await this.readAllocation();
        if (current.kind !== 'connected' || current.connectionId !== fence.connectionId)
          return true;
        const latest = await readRoute(this.db, route.sessionId);
        if (
          latest?.state !== 'ready' ||
          latest.grant === null ||
          memberHandleForSession(latest.grant, route.sessionId) !== handle ||
          deadline <= Date.now()
        )
          return true;
        const socket = this.boundWrapperSocket(current);
        if (socket === null) return false;
        const gitSigning = this.gitSigningFor(socket, await this.workspaceGitSigning());
        return this.trySendFrame(socket, {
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
  private async sendSessionPrepareWithPerSessionHandle(input: {
    route: RouteRecord;
    sessionId: string;
    attemptId: string;
    ownerId: string | null;
    peer: ControlPlaneSessionPeer | null;
    fence: ControlRuntimeCredentialProxyFence | null;
  }): Promise<void> {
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
        await this.failPrepareAttempt(sessionId, attemptId);
        return;
      }
    } else {
      // Fence-keyed and idempotent: the same allocation/wrapper returns the same
      // persisted grant, a restart or reallocation returns a new one.
      const handle = await this.mintRuntimeProxyGrant(peer, fence, attemptId);
      if (typeof handle !== 'string') {
        await this.failPrepareAttempt(
          sessionId,
          attemptId,
          handle === null ? undefined : 'runtime_authorization_denied'
        );
        return;
      }
      // A wrapper restart or reallocation during the mint means another task
      // owns the current fence; drop out without failing the attempt it is
      // preparing.
      const afterMint = this.runtimeProxyFenceFor(await this.readAllocation());
      if (afterMint === null || !sameRuntimeProxyControlBinding(fence, afterMint)) return;
      // A member minted under the current fence is already bound; a member from
      // a superseded fence (wrapper restart or reallocation while the route is
      // still preparing) must be replaced, or the wrapper receives a stale
      // handle the proxy cannot resolve.
      if (
        member === undefined ||
        runtimeProxyHandleGrantId(member.handle) !== runtimeProxyHandleGrantId(handle) ||
        (this.env.RUNTIME_HANDLE_ISSUER === 'uts' && member.handle !== handle)
      ) {
        try {
          await this.bindRuntimeCredentialProxyHandle({
            ownerId,
            sessionId,
            kiloSessionId: route.spec.kiloSessionId,
            directory: route.spec.directory,
            handle,
          });
        } catch {
          await this.failPrepareAttempt(sessionId, attemptId);
          return;
        }
        // A restart during the bind supersedes this task too: do not send.
        const afterBind = this.runtimeProxyFenceFor(await this.readAllocation());
        if (afterBind === null || !sameRuntimeProxyControlBinding(fence, afterBind)) return;
        const refreshed = await readRoute(this.db, sessionId);
        if (!isCurrentPreparingAttempt(refreshed, attemptId)) return;
        if (refreshed.grant === null || refreshed.grant.kilo.runtimeProxy === undefined) return;
        route = refreshed;
      }
      mintedFence = fence;
    }

    await this.sendPreparedRouteFrame(sessionId, attemptId, mintedFence);
  }

  /**
   * Canonical adoption: one accepted handle per worktree scope. The first
   * prepare mints through its requesting member (single-flight so concurrent
   * preparers share one mint); a joiner copies the canonical string; a candidate
   * only replaces a canonical when it can be served and expires later. The mint
   * stays off the serial queue; claim/adopt runs on it. Returns `per-session`
   * when the scope must fall back to the legacy path.
   */
  private async sendSessionPrepareWithAdoptedScope(input: {
    route: RouteRecord;
    sessionId: string;
    attemptId: string;
    ownerId: string | null;
    peer: ControlPlaneSessionPeer | null;
    fence: ControlRuntimeCredentialProxyFence | null;
  }): Promise<'done' | 'per-session'> {
    const { route, sessionId, attemptId, ownerId, peer, fence } = input;
    const grant = route.grant;
    if (grant === null || grant.kilo.runtimeProxy === undefined) return 'done';
    if (fence === null || ownerId === null || peer === null) return 'per-session';
    const now = Date.now();
    const threshold = this.sandboxTimers().credentialGrantReissueBelowMs;
    const canonical = await this.selectCanonicalForScope(grant, fence, sessionId);
    const needsMint = canonical === null || !canonical.usable || canonical.exp - now < threshold;
    const mintKey = canonicalMintKey(scopeGrantId(grant), fence);
    let candidate = needsMint
      ? await this.canonicalHandleMints.shared(mintKey, peer, fence, attemptId)
      : null;
    if (needsMint && candidate === null) {
      const own = await this.canonicalHandleMints.direct(peer, fence, attemptId);
      candidate = own !== null && 'handle' in own ? own : null;
    }
    let claim = await this.claimAdoptedScopeHandle({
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
      const own = await this.canonicalHandleMints.direct(peer, fence, attemptId);
      claim = await this.claimAdoptedScopeHandle({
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
      await this.failPrepareAttempt(sessionId, attemptId, failureStage);
      return 'done';
    }
    await this.sendPreparedRouteFrame(sessionId, attemptId, fence);
    return 'done';
  }

  /**
   * Sends `session.prepare` for a preparing route, re-reading the route and the
   * allocation from one read so a restart between adoption and send cannot
   * deliver a stale handle.
   */
  private async sendPreparedRouteFrame(
    sessionId: string,
    attemptId: string,
    expectedFence: ControlRuntimeCredentialProxyFence | null
  ): Promise<void> {
    const state = await this.readAllocation();
    const socket = this.boundWrapperSocket(state);
    if (socket === null) return;
    if (snapshotRestorePending(this.db, state.allocationId)) return;
    const latest = await readRoute(this.db, sessionId);
    if (!isCurrentPreparingAttempt(latest, attemptId)) return;
    if (latest.grant === null || latest.grant.kilo.runtimeProxy === undefined) return;
    if (expectedFence !== null) {
      const sendFence = this.runtimeProxyFenceFor(state);
      if (sendFence === null || !sameRuntimeProxyControlBinding(expectedFence, sendFence)) return;
    }
    if (
      this.workspaceMcpBinding(latest) !== null &&
      resolveCloudAgentMcpUrl(this.env.CLOUD_AGENT_MCP_URL_OVERRIDE) === null
    ) {
      // The frame schema would reject this URL on every attempt. Fail now with
      // a configuration reason; the log names the key but never its value.
      logger
        .withFields({
          sandboxId: this.sandboxId,
          sessionId,
          attemptId,
          envKey: CLOUD_AGENT_MCP_URL_OVERRIDE_KEY,
        })
        .error(INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE);
      await this.failPrepareAttempt(
        sessionId,
        attemptId,
        'cloud_agent_mcp_url_invalid',
        'invalid_configuration'
      );
      return;
    }
    const cloudAgentMcp = await this.tryIssueCloudAgentMcpGrant(latest);
    const privateKey = await readCloudAgentNextSecret(
      this.env,
      'AGENT_ENV_VARS_PRIVATE_KEY',
      this.ctx
    ).catch(() => undefined);
    let frame: MaterializedPrepareFrame;
    try {
      frame = this.materializePrepareFrame(latest, socket, privateKey);
    } catch (error) {
      this.logPrepareFrameMaterializationFailure(latest, error);
      await this.failPrepareAttempt(sessionId, attemptId, materializationStage(error));
      return;
    }

    const workspaceOwned = this.requiresSandboxV1();
    const dispatch = async () => {
      const gitSigning = await this.workspaceGitSigning();
      const sendState = await this.readAllocation();
      if (this.boundWrapperSocket(sendState) !== socket) return null;
      const sendRoute = await readRoute(this.db, sessionId);
      if (!isCurrentPreparingAttempt(sendRoute, attemptId)) return null;
      if (sendRoute.grant === null || sendRoute.grant.kilo.runtimeProxy === undefined) return null;
      if (expectedFence !== null) {
        const sendFence = this.runtimeProxyFenceFor(sendState);
        if (sendFence === null || !sameRuntimeProxyControlBinding(expectedFence, sendFence))
          return null;
      }
      if (
        workspaceOwned &&
        (this.workspaceSpec()?.desiredState !== 'ready' ||
          this.workspaceStopFlight !== null ||
          sendRoute.attemptDeadlineAt <= Date.now())
      )
        return null;
      const credentials = controlPlaneSessionCredentialsPayloadSchema.parse({
        ...this.prepareCredentials(
          sendRoute.grant,
          sessionId,
          this.gitSigningFor(socket, gitSigning)
        ),
        ...(cloudAgentMcp ? { cloudAgentMcp } : {}),
      });
      if (!this.trySendFrame(socket, { ...frame, credentials })) return null;
      this.recordCloudAgentMcpSent(sendRoute, cloudAgentMcp);
      return sendRoute.grant;
    };
    const grant = await (workspaceOwned ? this.enqueue(dispatch) : dispatch());
    if (grant !== null) await this.markRouteCredentialsSent(sessionId, grant);
  }

  /**
   * Claims and commits the handle for one preparing route on the serial queue.
   * Every authorization and policy check runs before the accepted entry and the
   * requesting member's row commit together in one `transactionSync`, so a
   * failed check leaves no orphan. Returns `per-session` when the scope must
   * fall back, `remint` when a shared mint cannot bind for this requestor.
   */
  private claimAdoptedScopeHandle(input: {
    sessionId: string;
    attemptId: string;
    ownerId: string;
    kiloSessionId: string;
    candidate: CanonicalHandleMint | null;
    mintFence: ControlRuntimeCredentialProxyFence;
  }): Promise<ScopeHandleClaim> {
    return this.enqueue(async () => {
      const route = await readRoute(this.db, input.sessionId);
      if (!isCurrentPreparingAttempt(route, input.attemptId)) return { kind: 'stale' };
      const grant = route.grant;
      if (grant === null || grant.kilo.runtimeProxy === undefined) return { kind: 'stale' };
      const allocation = await this.readAllocation();
      const fence = this.runtimeProxyFenceFor(allocation);
      if (fence === null) return { kind: 'stale' };
      const scopeKey = scopeGrantId(grant);
      const now = Date.now();
      if (grant.expiresAt <= now) return { kind: 'fail' };

      const entries = await listAcceptedHandlesForScope(this.ctx.storage, scopeKey, fence, now);
      const acceptedDigests = new Set(entries.map(entry => entry.handleDigest));
      const marker = await hasAcceptedScopeHandle(this.ctx.storage, scopeKey, fence);
      if (
        readRuntimeContract(this.ctx.storage.kv, fence.allocationId) !== 'worktree' ||
        !isAdoptableWorktreeScope({ grant, acceptedMarker: marker })
      ) {
        return { kind: 'per-session' };
      }

      let candidate = input.candidate;
      const staleFence =
        candidate !== null &&
        (!sameRuntimeProxyControlBinding(input.mintFence, fence) ||
          (this.env.RUNTIME_HANDLE_ISSUER === 'uts' &&
            input.mintFence.connectionId !== fence.connectionId));
      if (staleFence) candidate = null;
      const canonical = await this.selectCanonicalForScope(grant, fence, input.sessionId);
      const choice = decideCanonicalHandle({
        canonical: canonical === null ? null : { handle: canonical.handle, exp: canonical.exp },
        canonicalUsable: canonical?.usable ?? false,
        candidate,
        now,
        thresholdMs: this.sandboxTimers().credentialGrantReissueBelowMs,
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
          this.env.RUNTIME_HANDLE_ISSUER === 'uts'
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

      const claims = await verifyRuntimeCredentialProxyHandle(this.env, finalHandle, this.ctx);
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
        const match = await lookupAcceptedHandle(this.ctx.storage, finalHandle, fence, now);
        if (match === undefined || match.scopeGrantId !== scopeKey) return { kind: 'fail' };
      }
      // A grant the rows do not change needs no policy refresh: the member rows
      // already carry the handle, and the maintenance path skips the same call
      // for an unchanged grant so a transient provider failure cannot fail a
      // preparation that writes no new shaping.
      if (updated !== grant && !(await this.applyCandidateGrantPolicy(updated))) {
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
      this.ctx.storage.transactionSync(() => {
        if (entry !== null) {
          const added = addAcceptedHandleSync(
            this.ctx.storage.kv,
            scopeKey,
            entry,
            now,
            'fence' in claims
          );
          if (added !== 'added' && added !== 'present') {
            committed = false;
            return;
          }
        }
        writeScopeGrant(this.db, updated);
      });
      if (!committed) return { kind: 'fail' };
      // The candidate replaced an existing canonical for every member: push it
      // to the members already serving the previous string.
      if (adoptCandidate && replacingCanonical) {
        await this.fanoutCanonicalCredentials(updated, allocation);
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
  private async selectCanonicalForScope(
    grant: SessionCredentialGrant,
    fence: ControlRuntimeCredentialProxyFence,
    requestorSessionId: string | null
  ): Promise<CanonicalHandleState | null> {
    const members = grant.kilo.runtimeProxy?.members ?? [];
    if (members.length === 0) return null;
    const entries = await listAcceptedHandlesForScope(this.ctx.storage, scopeGrantId(grant), fence);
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
      const claims = await verifyRuntimeCredentialProxyHandle(this.env, handle, this.ctx);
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

  private async runtimeProxyHandleClaims(
    handle: string
  ): Promise<{ exp: number; sessionId: string } | null> {
    const claims = await verifyRuntimeCredentialProxyHandle(this.env, handle, this.ctx);
    return claims === null ? null : { exp: claims.exp, sessionId: claims.sessionId };
  }

  /** The workspace whose MCP credential this route carries, or null when it has none. */
  private workspaceMcpBinding(route: RouteRecord): WorkspaceMcpBinding | null {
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

  private async tryIssueCloudAgentMcpGrant(
    route: RouteRecord
  ): Promise<CloudAgentMcpGrant | undefined> {
    const binding = this.workspaceMcpBinding(route);
    if (binding === null) return undefined;
    try {
      const ownerId = await this.requireOwner();
      if (ownerId === null || ownerId !== binding.ownerId) return undefined;
      return await withTimeout(
        this.cloudAgentMcpGrantFor(ownerId, binding),
        this.grantIssueTimeoutMs(),
        'Cloud Agent MCP grant issuance timed out'
      );
    } catch {
      logger
        .withFields({
          sandboxId: this.sandboxId,
          sessionId: route.sessionId,
          workspaceSessionId: binding.workspaceSessionId,
        })
        .warn('Optional Cloud Agent MCP grant unavailable; continuing without it');
      return undefined;
    }
  }

  private recordCloudAgentMcpSent(route: RouteRecord, grant: CloudAgentMcpGrant | undefined): void {
    const binding = grant === undefined ? null : this.workspaceMcpBinding(route);
    if (grant === undefined || binding === null) return;
    const sent = this.sentCloudAgentMcpExpiresAt.get(binding.workspaceSessionId);
    if (sent === undefined || grant.expiresAt > sent) {
      this.sentCloudAgentMcpExpiresAt.set(binding.workspaceSessionId, grant.expiresAt);
    }
  }

  /**
   * Offers a newer workspace MCP credential before a prompt when the one this
   * allocation last received is missing or due. This is how a renewed
   * workspace authority reaches a running runtime without a restart. The
   * current route grant is resent unchanged with it.
   */
  private async refreshCloudAgentMcp(route: RouteRecord, state: AllocationState): Promise<void> {
    const binding = this.workspaceMcpBinding(route);
    if (binding === null || route.grant === null) {
      return;
    }
    const sent = this.sentCloudAgentMcpExpiresAt.get(binding.workspaceSessionId);
    if (
      sent !== undefined &&
      sent * 1000 - Date.now() >= this.sandboxTimers().credentialGrantReissueBelowMs
    ) {
      return;
    }
    const grant = await this.tryIssueCloudAgentMcpGrant(route);
    if (grant === undefined || (sent !== undefined && grant.expiresAt <= sent)) return;
    const socket = this.boundWrapperSocket(state);
    const current = await readRoute(this.db, route.sessionId);
    if (socket === null || current?.state !== 'ready' || current.grant === null) return;
    const payload = controlPlaneSessionCredentialsPayloadSchema.parse({
      ...sessionCredentialsPayloadFromGrant(
        current.grant,
        route.sessionId,
        this.gitSigningFor(socket, await this.workspaceGitSigning())
      ),
      cloudAgentMcp: grant,
    });
    if (this.trySendFrame(socket, { type: 'session.credentials', ...payload })) {
      this.recordCloudAgentMcpSent(current, grant);
    }
  }

  /**
   * Makes a restarted attempt current in its Session DO. It never throws: an attempt that was not
   * announced admits no handle there, so its prepare fails and the route recovers.
   */
  private async announceRestartedAttempt(
    route: RouteRecord,
    lostAttemptId: string,
    state: AllocationState,
    stopEpoch: Promise<number>
  ): Promise<void> {
    try {
      const ownerId = await this.requireOwner();
      const peer = ownerId === null ? null : this.sessionPeerFor(ownerId, route.sessionId);
      if (peer === null) return;
      await withTimeout(
        peer.onRestartedAttempt({
          lostAttemptId,
          stopEpoch: await stopEpoch,
          view: await this.withContainer(
            routeView(route, true, sandboxPreparationProgress(state)),
            state
          ),
        }),
        this.grantIssueTimeoutMs(),
        'Restarted attempt announcement timed out'
      );
    } catch {
      // Fail closed: see above.
    }
  }

  /** Mint one runtime proxy handle for `fence`, bounded by the grant timeout. */
  private async mintRuntimeProxyGrant(
    peer: ControlPlaneSessionPeer,
    fence: ControlRuntimeCredentialProxyFence,
    attemptId: string
  ): Promise<RuntimeProxyGrantIssuance> {
    // A restarted attempt mints only after its Session DO made it current, on every dispatch path.
    await this.attemptAnnouncements.get(attemptId);
    try {
      return await withTimeout(
        peer.issueRuntimeCredentialProxyGrant(fence, { attemptId }),
        this.grantIssueTimeoutMs(),
        'Runtime credential proxy grant issuance timed out'
      );
    } catch {
      return null;
    }
  }

  /** The current allocation's runtime credential proxy fence, or null. */
  private runtimeProxyFenceFor(state: AllocationState): ControlRuntimeCredentialProxyFence | null {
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
    const stamp =
      this.env.RUNTIME_HANDLE_ISSUER === 'uts'
        ? this.ctx.storage.kv.get<{ connectionId: string; ordinal: number }>(
            'runtime_proxy_connection'
          )
        : undefined;
    return {
      plane: 'control',
      allocationId,
      providerInstanceId: providerRef,
      connectionId,
      ...(this.env.RUNTIME_HANDLE_ISSUER === 'uts'
        ? { connectionOrdinal: stamp?.connectionId === connectionId ? stamp.ordinal : 0 }
        : {}),
      wrapperInstanceId: wrapperId,
    };
  }

  private async admitRuntimeProxyOrigin(
    allocationId: string,
    { originProof: presented, purpose }: { originProof?: string; purpose?: 'presence-runner' }
  ): Promise<{ verifiedAllocationId?: string } | null> {
    const proof = typeof presented === 'string' ? presented : undefined;
    const pin = this.providerPin;
    const payer = pin?.billing?.subject;
    const input = {
      storage: this.ctx.storage.kv,
      env: this.env,
      ctx: this.ctx,
      owner: {
        userId: (await this.requireOwner()) ?? undefined,
        orgId: payer?.type === 'org' ? payer.id : pin?.byoc?.organizationId,
      },
      provider: this.currentProvider(),
      allocationId,
      outboundId: this.outboundContainerIdFor(),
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

  /** Fail one preparation attempt, fenced by attempt id (late mint failure). */
  private async failPrepareAttempt(
    sessionId: string,
    attemptId: string,
    stage = 'prepare_dispatch_failed',
    reason: ControlPlaneFailureReason = 'workspace_setup_failed'
  ): Promise<void> {
    await this.enqueue(async () => {
      const state = await this.readAllocation();
      await failCurrentAttempt(this.routeContext(state), sessionId, attemptId, reason, stage);
    });
  }

  /**
   * The ordered incarnation for the current allocation and wrapper. A new pair takes the next
   * sequence and is persisted before any Session DO sees it; a reconnect of the same wrapper keeps
   * the sequence, because it is the same runtime incarnation.
   */
  private sessionSyncIncarnation(state: AllocationState): SessionSyncIncarnation | null {
    const { allocationId, wrapperId } = state;
    if (allocationId === null || wrapperId === null) return null;
    const stored = this.ctx.storage.kv.get<SessionSyncIncarnation>(SESSION_SYNC_INCARNATION_KEY);
    if (
      stored !== undefined &&
      stored.allocationID === allocationId &&
      stored.wrapperInstanceID === wrapperId
    ) {
      return stored;
    }
    const next: SessionSyncIncarnation = {
      allocationID: allocationId,
      wrapperInstanceID: wrapperId,
      incarnationSeq: (stored?.incarnationSeq ?? 0) + 1,
    };
    this.ctx.storage.kv.put(SESSION_SYNC_INCARNATION_KEY, next);
    return next;
  }

  /**
   * Asks every chat in this sandbox to bind Session Sync's producer lease to the connected
   * incarnation. A chat whose lease already matches answers without I/O; the first hello after a
   * recreation or a wrapper restart commits the transition. A failed chat is recorded and does not
   * stop the sandbox: its uploads stay fenced until a later route prepare or grant resolution
   * retries through the same ordered bind.
   */
  private async ensureSessionSyncLeases(state: AllocationState): Promise<void> {
    const incarnation = this.sessionSyncIncarnation(state);
    if (incarnation === null) return;
    const ownerId = await this.requireOwner();
    if (ownerId === null) return;
    const routes = await listRoutes(this.db);
    // One shared deadline for the whole hello: a multi-chat worktree binds its chats with
    // bounded concurrency, and a slow Session Sync cannot delay readiness by one timeout per
    // chat. A route not reached in time stays unbound and retries on its next upload.
    const { skipped } = await bindWithinDeadline({
      items: routes,
      deadlineAt: Date.now() + SESSION_SYNC_LEASE_BIND_MS,
      bind: (route, timeoutMs) =>
        this.bindSessionLease(ownerId, route.sessionId, incarnation, timeoutMs),
    });
    if (skipped > 0) {
      logger
        .withFields({
          logTag: 'session_sync_lease_bind_deadline',
          allocationId: incarnation.allocationID,
          skipped,
          routeCount: routes.length,
        })
        .info('Session Sync lease binds left for later uploads after the hello deadline');
    }
  }

  private async bindSessionLease(
    ownerId: string,
    sessionId: string,
    incarnation: SessionSyncIncarnation,
    timeoutMs = SESSION_SYNC_LEASE_BIND_MS
  ): Promise<HostedLeaseDecision> {
    const peer = this.sessionPeerFor(ownerId, sessionId);
    if (peer === null) return { kind: 'unavailable', code: 'peer_unavailable' };
    try {
      const decision = await withTimeout(
        peer.ensureHostedLease(incarnation),
        timeoutMs,
        'Session Sync lease bind timed out'
      );
      if (decision.kind === 'unavailable') {
        logger
          .withFields({
            logTag: 'session_sync_lease_advance_failed',
            sessionId,
            allocationId: incarnation.allocationID,
            code: decision.code,
          })
          .warn('Session Sync lease bind failed; the next attempt retries');
      }
      return decision;
    } catch (error) {
      logger
        .withFields({
          logTag: 'session_sync_lease_advance_failed',
          sessionId,
          allocationId: incarnation.allocationID,
          errorClass: error instanceof Error ? error.name : typeof error,
        })
        .warn('Session Sync lease bind failed; the next attempt retries');
      return { kind: 'unavailable', code: 'bind_failed' };
    }
  }

  /**
   * Binds one chat's lease with the Sandbox DO's OWN current incarnation. The upload
   * authorization asks for this when no lease is bound yet, so a paused caller can never name the
   * incarnation that gets committed.
   */
  async ensureSessionSyncLeaseForSession(sessionId: string): Promise<SessionSyncLeaseBindResult> {
    await this.initialized;
    if (!SESSION_SYNC_SESSION_ID.test(sessionId)) return { kind: 'unavailable' };
    const ownerId = await this.requireOwner();
    if (ownerId === null) return { kind: 'unavailable' };
    const incarnation = this.sessionSyncIncarnation(await this.readAllocation());
    if (incarnation === null) return { kind: 'unavailable' };
    const decision = await this.bindSessionLease(ownerId, sessionId, incarnation);
    if (decision.kind === 'unavailable') return { kind: 'unavailable' };
    if (decision.kind === 'stale_incarnation') return { kind: 'stale_incarnation' };
    if (decision.kind === 'not_hosted') {
      return {
        kind: 'not_hosted',
        allocationID: incarnation.allocationID,
        wrapperInstanceID: incarnation.wrapperInstanceID,
      };
    }
    return {
      kind: 'bound',
      allocationID: incarnation.allocationID,
      wrapperInstanceID: incarnation.wrapperInstanceID,
      producerEpoch: decision.producerEpoch,
    };
  }

  private async notifySession(
    sessionId: string,
    notification: SandboxNotification,
    deadlineAt: number,
    signal: AbortSignal
  ): Promise<void> {
    // One owner per sandbox (B3 review 5), stored on first prepare/registration.
    // The Session DO name is `ownerId:sessionId`, so resolve that stored owner
    // here rather than the bare session id.
    const ownerId = await this.requireOwner();
    if (Date.now() >= deadlineAt || signal.aborted) throw new Error('Notification expired');
    if (ownerId === null) throw new Error('Notification owner unavailable');
    const peer = this.sessionPeerFor(ownerId, sessionId);
    if (peer === null) throw new Error('Notification peer unavailable');
    // A transcript batch carries the delivery identity its dispatcher pinned on
    // the first send, so a retry is deduplicated by the Session DO receipt.
    await withCallScope({ deadlineAt, signal }, async () => {
      const target =
        this.sessionPeerFor(ownerId, sessionId, {
          retry: stubRetryForDeadline(deadlineAt),
        }) ?? peer;
      switch (notification.kind) {
        case 'events':
          return target.onEvents(notification.payload);
        case 'route':
          return target.onRoute(notification.payload);
        case 'outcome': {
          // The first RPC argument is the merge-base outcome, byte-for-byte.
          // The bounded subtype travels as the optional second argument, which
          // a Session DO from the merge base ignores.
          const { assistantUnknownSubtype, ...outcome } = notification.payload;
          return assistantUnknownSubtype === undefined
            ? target.onOutcome(outcome)
            : target.onOutcome(outcome, { assistantUnknownSubtype });
        }
        case 'workspace_stopped':
          return target.onWorkspaceStopped(notification.payload);
        case 'worktree_changes':
          return target.onWorktreeChangesReady(notification.payload).then(subscribed => {
            // A deleted or moved session leaves; a later read subscribes it again.
            if (subscribed === false) {
              this.ctx.storage.kv.delete(
                worktreeSubscriberKey(notification.payload.worktreeId, sessionId)
              );
            }
          });
        case 'workspace_artifacts':
          return target.onWorkspaceArtifactsChanged(notification.payload);
      }
    });
  }

  private resolveSessionPeer(
    ownerId: string,
    sessionId: string,
    options?: DurableObjectNamespaceGetDurableObjectOptions
  ): ControlPlaneSessionPeer | null {
    const namespace = sandboxSessionPeerNamespace<ControlPlaneSessionPeer>(this.env);
    return namespace === undefined
      ? null
      : namespace.getByName(sessionDoName(ownerId, sessionId), options);
  }

  /**
   * The Kilo runtime that runs this allocation. The connected wrapper reports the
   * runtime it runs. Before it connects, the sandbox's stored harness attributes the
   * run, so a startup failure is not `unknown`. That fallback is exact in production,
   * where preinstalled images carry only v1. The local v2 image overrides it, so a
   * local v2 run is attributed correctly only after its wrapper connects.
   */
  private async allocationRuntimeHarness(
    state: AllocationState
  ): Promise<RuntimeHarness | undefined> {
    const socket = this.boundWrapperSocket(state);
    const reported = socket === null ? undefined : this.readAttachment(socket)?.runtimeHarness;
    return reported ?? (await this.storedRuntimeHarness());
  }

  private async storedRuntimeHarness(): Promise<RuntimeHarness | undefined> {
    return z
      .enum(RUNTIME_HARNESSES)
      .optional()
      .parse(await this.ctx.storage.get(RUNTIME_HARNESS_KEY));
  }

  private boundWrapperSocket(state: AllocationState): WebSocket | null {
    if (state.kind !== 'connected' || state.allocationId === null || state.connectionId === null) {
      return null;
    }
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.readAttachment(ws);
      if (
        attachment?.allocationId === state.allocationId &&
        attachment.connectionId === state.connectionId
      ) {
        return ws;
      }
    }
    return null;
  }

  private trySendFrame(ws: WebSocket, frame: ControlPlaneWrapperFrame): boolean {
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private async runEffect(effect: AllocationEffect, state: AllocationState): Promise<void> {
    switch (effect.type) {
      case 'create':
        if (this.createInFlight) return;
        // H3: the provider call runs off the serialized queue; its result
        // re-enters through applyEvent fenced on allocationId.
        this.ctx.waitUntil(this.runCreate(effect.allocationId));
        return;
      case 'stop':
        this.ctx.waitUntil(this.runStop(effect.stopAttempt));
        return;
      case 'lease':
        this.ctx.waitUntil(this.runLease());
        return;
      case 'close-socket':
        await this.runCloseSocket(state);
        return;
    }
  }

  private async runCreate(allocationId: string): Promise<void> {
    this.createInFlight = true;
    try {
      const state = await this.readAllocation();
      if (state.kind !== 'creating' || state.allocationId !== allocationId) return;
      let createdRef: string | null = null;
      let billingAdmissionDeadlineAt: number | undefined;
      let billingAdmissionTimedOut = false;
      let logSnapshotCreateFailure: ((willRetry: boolean) => void) | undefined;
      let willRetrySnapshotCreate = false;
      let selectedLaunch:
        | { options: ProviderLaunchOptions; selection: SnapshotStartSelection | null }
        | undefined;
      try {
        const pin = this.providerPin;
        if (pin === null) throw new ProviderCreationError('invalid_configuration');
        const cohort = {
          preparingRoutes: (await listRoutes(this.db))
            .filter(route => route.state === 'preparing')
            .map(route => ({
              orgId: route.credentialSource?.orgId,
              billingOrigin: route.credentialSource?.billingOrigin,
            })),
          sandboxKind: pin.sandboxKind,
          sandboxId: this.sandboxId,
        };
        const harness = await this.runtimeHarness(pin.provider, cohort);
        const credential = generateSandboxCredential();
        const selection = selectStartup(this.env, pin.provider, cohort, harness);
        const createDeadline =
          state.createDeadlineAt ?? Date.now() + this.sandboxTimers().providerCreateMs;
        const startupCommandFor = (launchDeadline: number) =>
          withTimeout(
            downloadedStartup({
              env: this.env,
              ctx: this.ctx,
              descriptor: selection.descriptor,
              harness,
              sandboxId: this.sandboxId,
              allocationId,
              deadlineAt: launchDeadline + this.sandboxTimers().wrapperFirstConnectMs,
            }),
            remainingMs(launchDeadline),
            'Runtime preflight timed out'
          );
        const startupCommand = await startupCommandFor(createDeadline);
        const launchEnv = await this.wrapperLaunchEnv(credential, allocationId, pin.provider);
        if (pin.billing) await assertContainerAccountAvailable(this.env, pin.billing);
        await this.assertV1ComputeAdmission();
        const retainedWorkspace = this.provider.retainedWorkspace;
        let restoringRetainedDisk = false;
        if (retainedWorkspace && this.retainedWorkspaceDeletion()) {
          throw new ProviderCreationError('stopping');
        }
        // A release that started owns the disk. Refuse before the provider
        // lookup, which would advance the teardown outside the alarm's backoff.
        if (retainedWorkspace && this.retainedWorkspaceRelease()?.startedAt !== undefined) {
          throw new RetainedWorkspaceReleasePendingError();
        }
        const verifiedDisk =
          retainedWorkspace && this.requiresSandboxV1()
            ? (await this.readWorkspaceStop()).retainedDisk
            : undefined;
        const retainedAvailable =
          retainedWorkspace &&
          (await withTimeout(
            retainedWorkspace.available(verifiedDisk?.providerRef),
            remainingMs(createDeadline),
            'Retained workspace lookup timed out'
          ));
        if (verifiedDisk !== undefined && !retainedAvailable)
          throw new ProviderCreationError('stopping');
        if (retainedAvailable) {
          await this.trackRetainedWorkspace(allocationId, JSON.stringify(selection));
          const disk = readWorkspaceSnapshotAllocation(this.db);
          restoringRetainedDisk =
            disk?.allocationId === allocationId && disk.restore?.confirmed === true;
          selectedLaunch = { options: {}, selection: null };
        } else {
          const workspaceSnapshot = await this.workspaceSnapshotLaunch(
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
              : this.provider.environmentSnapshots?.phase === 'create'
                ? await this.environmentSnapshotLaunch(state, allocationId, createDeadline)
                : undefined;
        }
        const snapshot = selectedLaunch?.options.snapshot;
        const intent: ProviderCreateIntent = {
          intentId: allocationId,
          createdAt: Date.now(),
          allocationName: pin.allocationName ?? this.sandboxId,
          containment: this.resolvedContainment(),
          ...(snapshot && snapshotStartsDuringCreate(this.provider, snapshot) ? { snapshot } : {}),
          ...(pin.billing === null ? {} : { billing: pin.billing }),
        };
        // Serialize admission setup with alarm failure notifications. Start the RPC
        // here, but await its result off the queue so an outage cannot block alarms.
        const pendingCreate = await this.enqueue(async () => {
          const afterPreflight = await this.readAllocation();
          if (
            !this.workspaceMutable() ||
            this.workspaceStopFlight !== null ||
            afterPreflight.kind !== 'creating' ||
            afterPreflight.allocationId !== allocationId
          )
            return undefined;

          // Preflight failures must not pin a harness or mark this sandbox as legacy v1.
          await this.ctx.storage.put({
            [RUNTIME_HARNESS_KEY]: harness,
            [CREDENTIAL_HASH_KEY]: await hashSandboxCredential(credential),
          });
          // The workspace is in use again: cancel the grace timer and reuse the
          // retained disk. A release that already started owns the disk, so this
          // create must not reuse it.
          if (retainedWorkspace) {
            const cancelled = await this.cancelRetainedWorkspaceRelease('workspace_resumed');
            if (!cancelled && this.retainedWorkspaceRelease()?.startedAt !== undefined)
              throw new RetainedWorkspaceReleasePendingError();
          }
          if (providerSupports(pin.provider, 'meteredBilling')) {
            billingAdmissionDeadlineAt = await nativeBillingAdmissionDeadlineAt(
              this.ctx.storage,
              await listRoutes(this.db),
              allocationId,
              this.sandboxTimers(),
              Date.now()
            );
          }
          if (billingAdmissionDeadlineAt !== undefined) {
            await this.armAlarm(state);
            if (
              billingAdmissionDeadlineAt - Date.now() <
              this.sandboxTimers().billingAdmissionMinimumMs
            ) {
              billingAdmissionTimedOut = true;
              throw new Error('Native billing admission deadline reached');
            }
          }
          const workspace = this.requiresSandboxV1() ? this.requireLiveWorkspace() : null;
          if (
            workspace !== null &&
            workspace.spec.repositories.length > 0 &&
            !restoringRetainedDisk &&
            intent.snapshot?.kind !== 'workspace' &&
            selectedLaunch?.selection?.source !== 'workspace' &&
            (this.workspacePrepareFlight?.generation !== workspace.allocationGeneration ||
              this.workspacePrepareFlight.cloneAuthorizedUntil <= Date.now())
          ) {
            throw new ProviderCreationError('invalid_configuration');
          }
          // N2: create and launch share one bound (the create deadline).
          const startedAt = Date.now();
          const result = withTimeout(
            this.provider.create(intent),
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
              sandboxId: this.sandboxId,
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
          await clearNativeBillingAdmissionDeadline(this.ctx.storage);
          billingAdmissionDeadlineAt = undefined;
        }
        if ('unresolved' in created) {
          willRetrySnapshotCreate = await this.dispatchCreateFailed(allocationId);
          return;
        }
        // N4: persist the ref before launch so an accepted `hello` never sees null.
        createdRef = created.providerRef;
        if (pin.provider === 'cloudflare-containers') {
          try {
            const containerInstanceId = this.env.SANDBOX_CONTAINERS.idFromName(
              this.sandboxId
            ).toString();
            logControlDiagnostic('container_launch_identity', {
              sandboxId: this.sandboxId,
              allocationId,
              allocationName: intent.allocationName,
              provider: pin.provider,
              containerInstanceId,
            });
          } catch {
            // Observability cannot turn a successful provider create into a failed allocation.
          }
        }
        await this.dispatchResult({
          type: 'provider-ref',
          at: Date.now(),
          allocationId,
          providerRef: createdRef,
        });
        const current = await this.readAllocation();
        if (current.kind !== 'creating' || current.allocationId !== allocationId) {
          await this.stopRef(createdRef, allocationId);
          return;
        }
        const launchDeadline = current.createDeadlineAt ?? createDeadline;
        const launch =
          selectedLaunch ??
          (await this.environmentSnapshotLaunch(current, allocationId, launchDeadline));
        // Persist a placeholder before the launch so a `hello` accepted while it
        // runs confirms this allocation, and that confirmation outlives the
        // allocation stopping before the launch resolves.
        await beginRepositoryLaunch(this.ctx.storage, allocationId, selection.mode);
        if (Date.now() >= launchDeadline) {
          const error = new SandboxLaunchDeadlineError();
          if (launch.options.snapshot !== undefined) {
            logControlDiagnostic(
              'snapshot_launch_failed',
              {
                sandboxId: this.sandboxId,
                allocationId,
                source: launch.selection?.source ?? 'image',
                failureStage: 'launch_deadline',
                reason: 'launch_deadline',
                errorName: diagnosticCause(error.name),
                cause: diagnosticCause(error.message),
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
          ...(this.requiresSandboxV1() ? { leaseAtLeastMs: this.workspaceLeaseMs() } : {}),
        };
        this.launchInFlightAllocationId = allocationId;
        let launched: { result: ProviderLaunchResult; owned: boolean };
        try {
          launched = await this.launchWithSnapshotRetry({
            allocationId,
            createdRef,
            launchDeadline,
            selection: launch.selection,
            launchEnv,
            startupCommand,
            startupCommandFor,
            launchOptions,
          });
        } finally {
          if (this.launchInFlightAllocationId === allocationId)
            this.launchInFlightAllocationId = null;
        }
        const snapshotMissed =
          launch.selection !== null &&
          (launched.result.snapshotFailed === true || launched.result.startSource !== 'repository');
        await this.enqueue(async () => {
          const disk = readWorkspaceSnapshotAllocation(this.db);
          if (
            disk?.allocationId === allocationId &&
            disk.restore?.confirmed === false &&
            disk.restore.confirmation !== 'hello'
          ) {
            writeWorkspaceSnapshotAllocation(this.db, {
              ...disk,
              restore: snapshotMissed ? disk.restore : { ...disk.restore, confirmed: true },
              recovery: undefined,
            });
            logControlDiagnostic('workspace_snapshot_restore', {
              sandboxId: this.sandboxId,
              workspaceId: disk.owner.workspaceId,
              allocationId,
              sourceAllocationId: disk.restore.sourceAllocationId,
              reason: snapshotMissed ? 'unexpected_image_start' : 'confirmed',
            });
          }
          const latest = await this.readAllocation();
          if (latest.allocationId !== allocationId || latest.kind !== 'connected') return;
          if (snapshotMissed && launch.selection !== null) {
            // Only a wrapper that connected during the launch reaches here: the
            // retry loop fails an unowned allocation. It must not prepare the
            // image as if it were the requested snapshot.
            await this.failConnectedSnapshotMiss(
              latest,
              launch.selection,
              launched.result.snapshotFailed === true
                ? (launched.result.snapshotFailureReason ?? 'transient')
                : 'unsupported'
            );
            return;
          }
          for (const route of await listRoutes(this.db)) {
            if (route.state === 'preparing') this.sendSessionPrepare(latest, route);
          }
        });
        await this.recordLaunch(allocationId, launched.result.startSource);
        // A wrapper connected while the launch was in flight owns the
        // allocation; never stop or relaunch it.
        if (launched.owned) return;
        await this.dispatchResult({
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
          await clearNativeBillingAdmissionDeadline(this.ctx.storage);
        }
        if (isContainersLaunchInterrupted(error)) {
          logControlDiagnostic('launch_interrupted', { sandboxId: this.sandboxId, allocationId });
          return;
        }
        if (error instanceof V1Failure && error.code === 'compute_not_entitled') {
          await this.failCreationRoutes(allocationId, false, 'billing_blocked');
          return;
        }
        if (error instanceof RetainedWorkspaceReleasePendingError) {
          // The disk is being released. Fail the route with the retryable
          // pending-disk reason instead of spending the create-attempt budget
          // on a create that cannot run until the teardown finishes.
          await this.failCreationRoutes(allocationId, false, 'disk_recovery_pending');
          return;
        }
        if (error instanceof ProviderSnapshotCreationError) {
          await this.failSnapshotStart(
            allocationId,
            this.snapshotStartFailure(selectedLaunch?.selection ?? null, error.reason)
          );
          return;
        }
        if (error instanceof RetiredSandboxProviderError) {
          logControlDiagnostic(
            'create_failed',
            {
              allocationName: this.providerPin?.allocationName ?? this.sandboxId,
              stage: createdRef === null ? 'create' : 'launch',
              permanentReason: 'invalid_configuration',
              errorName: diagnosticCause(error.name),
              cause: diagnosticCause(error.message),
            },
            'warn'
          );
          await this.failCreationRoutes(allocationId, false, 'invalid_configuration');
          return;
        }
        if (error instanceof WorkspaceSnapshotLaunchError) {
          await this.failWorkspaceSnapshotStart(allocationId, error.reason, error.detail);
          return;
        }
        if (error instanceof EnvironmentSnapshotRequiredError) {
          await this.failEnvironmentSnapshotRequired(allocationId, error.block);
          return;
        }
        if (error instanceof EnvironmentSnapshotUnusableError) {
          await this.failEnvironmentSnapshotUnusable(allocationId, error);
          return;
        }
        if (error instanceof SnapshotStartFailureError) {
          await this.failSnapshotStart(allocationId, error);
          return;
        }
        if (
          error instanceof ByocVercelProviderError ||
          error instanceof VercelScmContainmentError ||
          error instanceof SandboxNetworkPolicyError
        ) {
          await this.failCreationRoutes(allocationId, false, error.reason);
          return;
        }
        const launchFailure =
          error instanceof NativeStartupProbeTimeoutError
            ? error.code
            : error instanceof SandboxLaunchDeadlineError &&
                this.currentProvider() === 'cloudflare-containers'
              ? 'launch_deadline'
              : undefined;
        // Only a positively identified transient storage read failure reaches
        // the bounded storage ladder, and only before any provider work: a
        // release read during a snapshot relaunch already spent a create and a
        // launch, so it keeps the ordinary create budget.
        const transientStorage =
          error instanceof RuntimeReleaseStorageError && error.transient && createdRef === null;
        logControlDiagnostic(
          'create_failed',
          {
            allocationName: this.providerPin?.allocationName ?? this.sandboxId,
            stage: createdRef === null ? 'create' : 'launch',
            step: error instanceof RuntimeReleaseStorageError ? error.step : undefined,
            attempt: state.createAttempt,
            storageRetries: state.createStorageRetry?.retries,
            launchFailure,
            transientStorage,
            permanentReason:
              error instanceof ProviderCreationError ? (error.permanentReason ?? 'none') : 'none',
            errorName: error instanceof Error ? diagnosticCause(error.name) : 'unknown',
            cause: error instanceof Error ? diagnosticCause(error.message) : 'unknown',
          },
          'warn'
        );
        const capacityFailure = getContainerCapacityFailureReason(error);
        if (capacityFailure) {
          await this.failCreationRoutes(allocationId, false, capacityFailure);
          return;
        }
        if (
          billingAdmissionTimedOut ||
          (error instanceof ProviderCreationError &&
            error.code === 'meter_unavailable' &&
            (state.createAttempt >= CREATE_ATTEMPT_LIMIT ||
              (billingAdmissionDeadlineAt !== undefined &&
                Date.now() >= billingAdmissionDeadlineAt)))
        ) {
          await this.failCreationRoutes(allocationId, false, 'billing_unavailable');
          return;
        }
        const providerFailure = providerFailureReason(error);
        if (providerFailure) {
          await this.failCreationRoutes(
            allocationId,
            false,
            providerFailure,
            undefined,
            error instanceof ProviderCreationError ? error.billingFailure : undefined
          );
          return;
        }
        // N5: only clean up a container the reducer still owns. If a `hello`
        // was accepted during a slow launch, the sandbox has an owner and must
        // not be destroyed here.
        if (createdRef !== null) {
          const latest = await this.readAllocation();
          if (latest.kind === 'creating' && latest.allocationId === allocationId) {
            await this.stopRef(createdRef, allocationId);
          }
        }
        willRetrySnapshotCreate = await this.dispatchCreateFailed(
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
      this.createInFlight = false;
      await this.resumePreparationAfterStop();
    }
  }

  private async resumePreparationAfterStop(): Promise<void> {
    await this.enqueue(async () => {
      const pending = await this.readAllocation();
      // Stop can finish before the launch or its reconciliation returns.
      if (pending.kind === 'stopped' && (await routeRetryAllowed(this.routeContext(pending)))) {
        await this.applyEvent({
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
  private async runtimeHarness(
    provider: AgentSandboxProvider,
    cohort: StartupCohortContext
  ): Promise<RuntimeHarness> {
    // The workspace spec pins the harness. A sandbox_v1 workspace must never fall
    // back to Kilo v1 because it has no chat yet.
    if (this.workspaceSpec()?.harness === 'kilo2') return 'kilo2';
    const stored = await this.storedRuntimeHarness();
    if (stored !== undefined) return stored;
    return (await this.ctx.storage.get(CREDENTIAL_HASH_KEY)) === undefined
      ? newSandboxHarness(this.env, provider, cohort)
      : 'kilo';
  }

  private async trackRetainedWorkspace(allocationId: string, runtimeIdentity: string) {
    await this.enqueue(async () => {
      const current = await this.readAllocation();
      if (current.kind !== 'creating' || current.allocationId !== allocationId) return;
      const owner = this.snapshotOwner(await listRoutes(this.db));
      if (owner === null) {
        clearWorkspaceSnapshotAllocation(this.db);
        return;
      }
      const stop = this.requiresSandboxV1() ? await this.readWorkspaceStop() : undefined;
      const previous = readWorkspaceSnapshotAllocation(this.db);
      const retainedAllocationId = stop?.retainedDisk?.allocationId;
      const restore = retainedWorkspaceRestore(previous, owner, retainedAllocationId);
      writeWorkspaceSnapshotAllocation(this.db, {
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
   * Resolve the authoritative workspace tail for this allocation. `null` means
   * no tail applies (feature gate off or no descriptor); a descriptor that
   * exists but cannot start throws and is retained for "Start fresh".
   */
  private async workspaceSnapshotLaunch(
    allocationId: string,
    runtimeIdentity: string,
    image: 'all-in-one' | 'runtime-free',
    launchDeadline: number
  ): Promise<{ request: SnapshotRestoreRequest; capturedAt: number } | null> {
    const log = (reason: string, sessionId?: string, workspaceId?: string) =>
      logControlDiagnostic('workspace_snapshot_launch', {
        sandboxId: this.sandboxId,
        allocationId,
        sessionId,
        workspaceId,
        reason,
      });
    const eligible = (route: RouteRecord) => this.workspaceSnapshotRouteEligible(route);
    const candidate = await this.enqueue(async () => {
      const current = await this.readAllocation();
      const routes = await listRoutes(this.db);
      const route = liveWorkspaceRoutes(routes)[0];
      if (current.kind !== 'creating' || current.allocationId !== allocationId) {
        log('allocation_changed', route?.sessionId);
        return null;
      }
      const previousDisk = readWorkspaceSnapshotAllocation(this.db);
      const owner = this.snapshotOwner(routes);
      const specOwned = isSandboxV1Workspace(this.workspaceSpec());
      if (owner === null || (route === undefined && !specOwned)) {
        clearWorkspaceSnapshotAllocation(this.db);
        log(
          route?.credentialSource ? 'not_workspace_scope' : 'missing_route_credentials',
          route?.sessionId
        );
        return null;
      }
      const previousRestore = previousDisk?.restore;
      const retry =
        previousDisk &&
        sameWorkspaceSnapshotIdentity(previousDisk.owner, owner) &&
        (previousRestore?.retryAfterStop ||
          (previousDisk.allocationId === allocationId && previousRestore?.attempt === 2))
          ? previousRestore.selected
          : undefined;
      writeWorkspaceSnapshotAllocation(this.db, {
        allocationId,
        runtimeIdentity,
        owner,
        ...(retry
          ? {
              restore: {
                sourceAllocationId: retry.sourceAllocationId,
                confirmed: false,
                confirmation: 'hello',
                selected: retry,
                attempt: 2,
              },
            }
          : {}),
      });
      log('tracking_initialized', route?.sessionId, owner.workspaceId);
      const skip = specOwned
        ? readWorkspaceSnapshotRaw(this.db, owner.workspaceId) === undefined
          ? 'missing_descriptor'
          : undefined
        : workspaceSnapshotRestoreSkip(this.db, owner, routes, eligible);
      const sessionLabel = route?.sessionId ?? owner.workspaceId;
      if (skip === 'missing_descriptor') {
        // A malformed descriptor reads as missing. Keep it authoritative: the
        // selection below fails instead of silently starting another source.
        if (!retry && readWorkspaceSnapshotRaw(this.db, owner.workspaceId) === undefined) {
          log(skip, sessionLabel, owner.workspaceId);
          return null;
        }
      } else if (skip !== undefined) {
        log(skip, sessionLabel, owner.workspaceId);
        return null;
      }
      return { owner, sessionId: sessionLabel, retry, specOwned };
    });
    if (candidate === null) return null;
    const snapshots = this.provider.workspaceSnapshots;
    if (snapshots === undefined) {
      log('unsupported_provider', candidate.sessionId, candidate.owner.workspaceId);
      if (readWorkspaceSnapshotRaw(this.db, candidate.owner.workspaceId) === undefined) return null;
      throw new WorkspaceSnapshotLaunchError(
        'unsupported',
        workspaceSnapshotFailureDetail('unsupported')
      );
    }
    const select = () =>
      selectWorkspaceSnapshotResult(
        this.db,
        candidate.owner,
        runtimeIdentity,
        snapshots.provider,
        candidate.sessionId
      );
    const selection = select();
    if (selection.kind === 'missing') {
      if (!candidate.retry) return null;
      throw new WorkspaceSnapshotLaunchError(
        'invalid_descriptor',
        workspaceSnapshotFailureDetail('invalid_descriptor', candidate.retry.capturedAt)
      );
    }
    if (selection.kind === 'unusable') {
      log(selection.reason, candidate.sessionId, candidate.owner.workspaceId);
      throw new WorkspaceSnapshotLaunchError(
        selection.reason,
        workspaceSnapshotFailureDetail(
          selection.reason,
          readWorkspaceSnapshot(this.db, candidate.owner.workspaceId)?.capturedAt
        )
      );
    }
    const descriptor = selection.descriptor;
    if (candidate.retry && JSON.stringify(candidate.retry) !== JSON.stringify(descriptor)) {
      throw new WorkspaceSnapshotLaunchError(
        'invalid_descriptor',
        workspaceSnapshotFailureDetail('invalid_descriptor', descriptor.capturedAt)
      );
    }
    // Read provider state outside the queue. Recheck the selected tail and route
    // cohort after the provider returns.
    const compatibility = await this.workspaceBaseWithinDeadline(
      snapshots,
      descriptor.baseImage,
      image,
      launchDeadline
    );
    return this.enqueue(async () => {
      const current = await this.readAllocation();
      const disk = readWorkspaceSnapshotAllocation(this.db);
      const routes = await listRoutes(this.db);
      const skip =
        current.kind !== 'creating' ||
        current.allocationId !== allocationId ||
        disk?.allocationId !== allocationId
          ? 'allocation_changed'
          : candidate.specOwned
            ? this.workspaceMutable() && sameWorkspaceSnapshotIdentity(disk.owner, candidate.owner)
              ? undefined
              : 'workspace_changed'
            : !workspaceSnapshotRoutesEligible(routes, eligible)
              ? 'route_ineligible'
              : undefined;
      if (skip !== undefined) {
        log(skip, candidate.sessionId, candidate.owner.workspaceId);
        return null;
      }
      const latest = readWorkspaceSnapshot(this.db, candidate.owner.workspaceId);
      if (JSON.stringify(latest) !== JSON.stringify(descriptor)) {
        const reason = 'invalid_descriptor';
        log(reason, candidate.sessionId, candidate.owner.workspaceId);
        throw new WorkspaceSnapshotLaunchError(
          reason,
          workspaceSnapshotFailureDetail(reason, latest?.capturedAt)
        );
      }
      if ('reason' in compatibility) {
        log(compatibility.reason, candidate.sessionId, candidate.owner.workspaceId);
        throw new WorkspaceSnapshotLaunchError(
          compatibility.reason,
          workspaceSnapshotFailureDetail(compatibility.reason, descriptor.capturedAt)
        );
      }
      writeWorkspaceSnapshotAllocation(this.db, {
        ...disk,
        restore: {
          sourceAllocationId: descriptor.sourceAllocationId,
          confirmed: false,
          confirmation: snapshots.confirmation,
          ...(snapshots.confirmation === 'hello'
            ? { selected: descriptor, attempt: candidate.retry ? 2 : 1 }
            : {}),
        },
      });
      log('selected', candidate.sessionId, candidate.owner.workspaceId);
      await notifyPreparingRoutes(this.routeContext(current), {
        step: 'restore',
        detail: 'Using workspace snapshot',
        snapshotCapturedAt: descriptor.capturedAt,
      });
      return {
        request: {
          kind: 'workspace',
          provider: descriptor.provider,
          snapshotId: descriptor.snapshotId,
          baseImage: descriptor.baseImage,
          currentBaseImage: compatibility.currentBaseImage,
          workspace: candidate.owner,
          sourceAllocationId: descriptor.sourceAllocationId,
          captureId: descriptor.captureId,
        },
        capturedAt: descriptor.capturedAt,
      };
    });
  }

  private async workspaceBaseWithinDeadline(
    snapshots: NonNullable<ProviderAdapter['workspaceSnapshots']>,
    capturedBase: string,
    image: 'all-in-one' | 'runtime-free',
    launchDeadline: number
  ): Promise<{ currentBaseImage: string } | { reason: 'image_unavailable' | 'image_mismatch' }> {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const budget = Math.min(1_000, launchDeadline - Date.now() - 1_000);
      if (budget <= 0) break;
      try {
        return await withTimeout(
          snapshots.compatibleBase(capturedBase, image),
          budget,
          'Snapshot image lookup timed out'
        );
      } catch {
        if (attempt === 2) break;
      }
    }
    return { reason: 'image_unavailable' };
  }

  /**
   * An environment that supplies build commands may only start from its own
   * snapshot. An environment without build commands starts from the base image
   * per the startup table, even if an older snapshot exists.
   */
  private async environmentSnapshotLaunch(
    state: AllocationState,
    allocationId: string,
    launchDeadlineAt: number
  ): Promise<{ options: ProviderLaunchOptions; selection: SnapshotStartSelection | null }> {
    const routes = await listRoutes(this.db);
    const workspace = this.workspaceSpec();
    // A sandbox_v1 workspace keeps its admitted environment and profile for the
    // first chat; a route may add work but never replace that pin.
    const specOwned = isSandboxV1Workspace(workspace);
    const selected = specOwned
      ? workspaceEnvironmentLaunchCandidate(workspace)
      : environmentLaunchCandidate(routes);
    const log = (fields: Record<string, string | number | boolean | undefined>) =>
      logControlDiagnostic('snapshot_launch', {
        sandboxId: this.sandboxId,
        allocationId,
        ...fields,
      });
    const environmentId = specOwned
      ? (workspace?.spec.environment?.environmentId ?? undefined)
      : routes.find(route => route.state === 'preparing')?.environment?.environmentId;
    const buildCommands = specOwned
      ? (workspace?.spec.environmentSetupCommandCount ?? 0)
      : routes
          .filter(route => route.state === 'preparing')
          .reduce((max, route) => Math.max(max, route.spec.environmentSetupCommandCount ?? 0), 0);
    if (buildCommands > 0) {
      // Build commands run only in an environment build. When no environment
      // snapshot can serve this start, rebuilding cannot help: fail at once.
      const unusable =
        this.provider.environmentSnapshots === undefined
          ? 'provider_no_snapshots'
          : 'reason' in selected && selected.reason === 'not_isolated'
            ? 'not_isolated'
            : null;
      if (unusable !== null) {
        log({ reason: unusable });
        throw new EnvironmentSnapshotUnusableError(
          unusable,
          ENVIRONMENT_SNAPSHOT_UNUSABLE_DETAIL[unusable],
          environmentId ?? ''
        );
      }
    }
    if (!('candidate' in selected)) {
      log({ reason: selected.reason });
      // An environment with build commands may not fall back to the image.
      if (buildCommands > 0) {
        throw new EnvironmentSnapshotRequiredError(
          this.environmentRequiredBlock(selected.reason, environmentId)
        );
      }
      return { options: {}, selection: null };
    }
    const { candidate } = selected;
    if (candidate.buildCommands === 0) {
      log({ reason: 'no_build_commands' });
      return { options: {}, selection: null };
    }
    const snapshots = this.provider.environmentSnapshots;
    if (snapshots === undefined) throw new ProviderCreationError('invalid_configuration');
    const lookup = await lookupEnvironmentSnapshot({
      namespace: this.env.ENVIRONMENT_BUILD,
      candidate,
      provider: snapshots.provider,
      launchDeadlineAt,
    });
    if (lookup.kind === 'resolved' && lookup.resolution.reason === 'provider_mismatch') {
      log({ reason: 'provider_mismatch' });
      throw new EnvironmentSnapshotUnusableError(
        'provider_mismatch',
        ENVIRONMENT_SNAPSHOT_UNUSABLE_DETAIL.provider_mismatch,
        candidate.reference.environmentId
      );
    }
    const decision = environmentSnapshotDecision(candidate, lookup);
    if (decision.kind === 'blocked') {
      log({
        reason: decision.block.reason,
        buildId: decision.block.buildId ?? undefined,
        environmentId: decision.block.environmentId,
      });
      await notifyPreparingRoutes(this.routeContext(state), {
        step: 'environment_snapshot',
        detail: decision.block.detail,
      });
      throw new EnvironmentSnapshotRequiredError(decision.block);
    }
    log({
      reason: lookup.kind === 'resolved' ? lookup.resolution.reason : lookup.kind,
      admission: lookup.kind === 'resolved' ? lookup.resolution.admission.status : undefined,
      sessionRevision: candidate.reference.configurationRevision,
      snapshotRevision:
        lookup.kind === 'resolved'
          ? (lookup.resolution.snapshot?.revision ?? undefined)
          : undefined,
      stale:
        lookup.kind === 'resolved' ? (lookup.resolution.snapshot?.stale ?? undefined) : undefined,
    });
    if (decision.snapshot !== undefined) {
      await notifyPreparingRoutes(this.routeContext(state), {
        step: 'environment_snapshot',
        detail: 'Using environment snapshot',
        ...(lookup.kind === 'resolved' && lookup.resolution.snapshot !== null
          ? { snapshotCapturedAt: lookup.resolution.snapshot.capturedAt }
          : {}),
      });
    }
    return {
      options: decision.snapshot === undefined ? {} : { snapshot: decision.snapshot },
      selection:
        decision.snapshot === undefined
          ? null
          : {
              source: 'environment',
              candidate,
              buildId: environmentBuildIdOfLookup(lookup),
            },
    };
  }

  private environmentRequiredBlock(
    reason: string,
    environmentId: string | undefined
  ): EnvironmentSnapshotBlock {
    const blockedEnvironmentId = environmentId ?? '';
    switch (reason) {
      case 'multiple_environments':
        return {
          reason: 'environment_snapshot_unavailable',
          detail: 'Sessions use different environment settings. Use matching settings and retry.',
          environmentId: blockedEnvironmentId,
          buildId: null,
        };
      case 'no_actor':
        return {
          reason: 'environment_snapshot_unavailable',
          detail: 'Could not verify the snapshot owner. Sign in again and retry.',
          environmentId: blockedEnvironmentId,
          buildId: null,
        };
      default:
        return {
          reason: 'environment_not_built',
          detail: 'No environment is selected. Choose an environment to start.',
          environmentId: blockedEnvironmentId,
          buildId: null,
        };
    }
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
  private async recordLaunch(
    allocationId: string,
    startSource: ProviderStartSource
  ): Promise<void> {
    await this.enqueue(async () => {
      const state = await this.readAllocation();
      const connected =
        state.allocationId === allocationId &&
        (state.kind === 'connected' || state.kind === 'disconnected');
      const existing = await readRepositoryLaunch(this.ctx.storage);
      if (existing?.allocationId !== allocationId) return;
      const confirmed = connected || existing.confirmed;
      await recordRepositoryLaunch(this.ctx.storage, {
        allocationId,
        startSource,
        startupMode: existing.startupMode ?? 'preinstalled',
        confirmed,
      });
      logControlDiagnostic('snapshot_start', {
        sandboxId: this.sandboxId,
        allocationId,
        source: startSource,
        confirmed,
      });
    });
  }

  /**
   * One provider start with one retry of the same snapshot artifact. A
   * permanent reason fails at once; a transient reason is observed twice before
   * failing. Each attempt has its own bound: the first ends at the create
   * deadline, and the retry gets a full repository startup bound after a
   * confirmed stop, so a slow first attempt cannot use up the retry. A wrapper
   * that connects while the launch is in flight owns the allocation, so it is
   * never stopped or relaunched.
   */
  private async launchWithSnapshotRetry(input: {
    allocationId: string;
    createdRef: string;
    launchDeadline: number;
    selection: SnapshotStartSelection | null;
    launchEnv: Record<string, string>;
    startupCommand: ProviderStartupCommand;
    startupCommandFor: (launchDeadline: number) => Promise<ProviderStartupCommand>;
    launchOptions: ProviderLaunchOptions;
  }): Promise<{ result: ProviderLaunchResult; owned: boolean }> {
    let launchDeadline = input.launchDeadline;
    let startupCommand = input.startupCommand;
    const snapshot = input.launchOptions.snapshot;
    const requestedSnapshot = snapshot !== undefined;
    const snapshotAtCreate = snapshot && snapshotStartsDuringCreate(this.provider, snapshot);
    const source = input.selection?.source ?? 'image';
    const workspaceRestoreRequiresHello =
      source === 'workspace' && this.provider.workspaceSnapshots?.confirmation === 'hello';
    for (let attempt = 1; ; attempt += 1) {
      const attemptStartedAt = Date.now();
      let durationMs = 0;
      const logAttempt = (
        outcome: 'restored' | 'failed' | 'cancelled',
        reason?: string,
        willRetry = false
      ) => {
        if (!requestedSnapshot || snapshotAtCreate) return;
        logControlDiagnostic('snapshot_restore_attempt_finished', {
          sandboxId: this.sandboxId,
          allocationId: input.allocationId,
          provider: this.currentProvider(),
          stage: 'provider_launch',
          snapshotKind: source,
          attempt,
          durationMs,
          outcome,
          reason,
          willRetry,
        });
      };
      const recordFailure = (
        failure: Omit<SnapshotLaunchFailureDiagnostic, 'source' | 'attempt' | 'elapsedMs'>,
        willRetry = false
      ): SnapshotLaunchFailureDiagnostic => {
        logAttempt('failed', failure.reason, willRetry);
        const diagnostic: SnapshotLaunchFailureDiagnostic = {
          ...failure,
          source,
          attempt,
          elapsedMs: Math.max(0, Date.now() - attemptStartedAt),
        };
        if (failure.failureStage !== 'provider_snapshot' || failure.reason === 'unsupported') {
          logControlDiagnostic(
            'snapshot_launch_failed',
            { sandboxId: this.sandboxId, allocationId: input.allocationId, ...diagnostic },
            'warn'
          );
        }
        return diagnostic;
      };
      if (Date.now() >= launchDeadline) {
        if (!requestedSnapshot) throw new SandboxLaunchDeadlineError();
        const diagnostic = recordFailure({
          failureStage: 'launch_deadline',
          reason: 'launch_deadline',
          errorName: 'Error',
          cause: 'Sandbox_launch_timed_out',
        });
        throw this.snapshotStartFailure(input.selection, 'transient', diagnostic);
      }
      let result: ProviderLaunchResult;
      let failure:
        | Omit<SnapshotLaunchFailureDiagnostic, 'source' | 'attempt' | 'elapsedMs'>
        | undefined;
      let timedOut = false;
      try {
        const pending = await this.enqueue(async () => {
          const current = await this.readAllocation();
          if (
            !this.workspaceMutable() ||
            this.workspaceStopFlight !== null ||
            current.allocationId !== input.allocationId ||
            current.kind !== 'creating'
          )
            return null;
          return {
            result: withTimeout(
              this.provider.launch(
                input.createdRef,
                { command: startupCommand, env: input.launchEnv },
                requestedSnapshot
                  ? {
                      ...input.launchOptions,
                      ...(input.launchOptions.deadlineAt === undefined
                        ? {}
                        : { deadlineAt: launchDeadline }),
                      snapshotDiagnostic: {
                        allocationId: input.allocationId,
                        source,
                        attempt,
                        startedAt: attemptStartedAt,
                      },
                    }
                  : input.launchOptions
              ),
              remainingMs(launchDeadline),
              'Sandbox launch timed out',
              () => {
                timedOut = true;
              }
            ),
          };
        });
        if (pending === null) throw new Error('The launch was superseded');
        result = await pending.result;
      } catch (error) {
        durationMs = Math.max(0, Date.now() - attemptStartedAt);
        if (isContainersLaunchInterrupted(error)) {
          logAttempt('cancelled', 'launch_interrupted');
          throw error;
        }
        // A create-time snapshot cannot be retried by launch. Retry creation
        // through the allocation lifecycle instead.
        if (!requestedSnapshot || snapshotAtCreate) {
          if (timedOut) throw new SandboxLaunchDeadlineError();
          throw error;
        }
        if (workspaceRestoreRequiresHello) {
          const providerFailure = providerFailureReason(error);
          if (providerFailure !== undefined && providerFailure !== 'sandbox_lost') {
            logAttempt('failed', providerFailure);
            throw error;
          }
        }
        failure = {
          failureStage: timedOut ? 'launch_deadline' : 'provider_rejection',
          reason: timedOut ? 'launch_deadline' : 'provider_rejected',
          errorName: error instanceof Error ? diagnosticCause(error.name) : 'unknown',
          cause: error instanceof Error ? diagnosticCause(error.message) : 'unknown',
        };
        result = { startSource: 'repository' };
      }
      durationMs = Math.max(0, Date.now() - attemptStartedAt);
      const startedFromSnapshot = !result.snapshotFailed && result.startSource === 'repository';
      if (!requestedSnapshot) return { result, owned: false };
      if (failure === undefined && startedFromSnapshot) {
        if (!result.awaitingSnapshotConfirmation) logAttempt('restored');
        return { result, owned: false };
      }
      const reason: SnapshotStartFailureReason =
        failure !== undefined
          ? 'transient'
          : result.snapshotFailed
            ? (result.snapshotFailureReason ?? 'transient')
            : 'unsupported';
      failure ??= {
        failureStage: 'provider_snapshot',
        reason,
        errorName: 'unknown',
        cause: reason,
      };
      // An owned allocation fails through `failConnectedSnapshotMiss`, which
      // handles a connected wrapper; the creation fail path does not.
      if (await this.allocationOwnedElsewhere(input.allocationId)) {
        recordFailure({
          ...failure,
          failureStage: 'allocation_owned',
          reason: 'allocation_owned',
        });
        return { result, owned: true };
      }
      if (snapshotStartFailureIsPermanent(reason) || attempt >= 2) {
        throw this.snapshotStartFailure(input.selection, reason, recordFailure(failure));
      }
      if (result.snapshotPreflightFailed) {
        recordFailure(failure, true);
        continue;
      }
      if (workspaceRestoreRequiresHello) {
        const cleanup = await this.enqueue(async () => {
          const state = await this.readAllocation();
          if (state.allocationId !== input.allocationId) return false;
          return this.failPendingWorkspaceRestore(state, reason);
        });
        if (cleanup) {
          recordFailure(failure, true);
          return { result, owned: true };
        }
        throw this.snapshotStartFailure(input.selection, reason, recordFailure(failure));
      }
      const retryStep = source === 'workspace' ? 'restore' : 'environment_snapshot';
      const retry = await this.stopForSnapshotRetry(
        input.createdRef,
        input.allocationId,
        retryStep
      );
      if (retry.result === 'owned') {
        recordFailure({
          ...failure,
          failureStage: 'allocation_owned',
          reason: 'allocation_owned',
        });
        return { result, owned: true };
      }
      if (retry.result === 'failed') {
        const diagnostic = recordFailure({
          failureStage: 'retry_stop',
          reason: 'stop_failed',
          errorName: retry.errorName,
          cause: retry.cause,
          launchFailureStage: failure.failureStage,
          launchErrorName: failure.errorName,
          launchCause: failure.cause,
        });
        throw this.snapshotStartFailure(input.selection, reason, diagnostic);
      }
      const previousDeadline = launchDeadline;
      launchDeadline = Date.now() + DEADLINE_MS.repositoryStartup;
      if (!(await this.startSnapshotRetry(input.allocationId, launchDeadline, retryStep))) {
        recordFailure({
          ...failure,
          failureStage: 'allocation_owned',
          reason: 'allocation_owned',
        });
        return { result, owned: true };
      }
      recordFailure(failure, true);
      logControlDiagnostic('snapshot_launch_retry', {
        sandboxId: this.sandboxId,
        allocationId: input.allocationId,
        source,
        attempt: attempt + 1,
        previousDeadlineAt: previousDeadline,
        deadlineAt: launchDeadline,
      });
      startupCommand = await input.startupCommandFor(launchDeadline);
    }
  }

  /**
   * Gives a snapshot launch retry its own bound by moving the create deadline,
   * and tells the preparing routes that the start is retried. Returns false
   * when the allocation is no longer this creating attempt.
   */
  private async startSnapshotRetry(
    allocationId: string,
    createDeadlineAt: number,
    step: 'restore' | 'environment_snapshot'
  ): Promise<boolean> {
    return this.enqueue(async () => {
      await this.applyEvent({
        type: 'snapshot-retry',
        at: Date.now(),
        allocationId,
        createDeadlineAt,
      });
      const state = await this.readAllocation();
      if (state.kind !== 'creating' || state.allocationId !== allocationId) return false;
      await notifyPreparingRoutes(this.routeContext(state), {
        step,
        detail: 'Retrying the snapshot start',
      });
      return true;
    });
  }

  private async allocationOwnedElsewhere(allocationId: string): Promise<boolean> {
    const latest = await this.readAllocation();
    return latest.kind !== 'creating' || latest.allocationId !== allocationId;
  }

  /**
   * Stops the failed launch before the retry starts the same sandbox again. A
   * container wedged in a snapshot start can take minutes to destroy, so the
   * stop repeats with the ladder's pauses until it is confirmed or the next
   * attempt would end after the retry stop bound. The preparing routes see the
   * wait, so the session does not sit on a frozen step for minutes.
   */
  private async stopForSnapshotRetry(
    createdRef: string,
    allocationId: string,
    step: 'restore' | 'environment_snapshot'
  ): Promise<
    { result: 'retry' | 'owned' } | { result: 'failed'; errorName: string; cause: string }
  > {
    const timers = this.sandboxTimers();
    const stopDeadline = Date.now() + timers.snapshotRetryStopMs;
    const pauses = timers.providerStopLadderMs;
    for (let stopAttempt = 0; ; stopAttempt += 1) {
      if (await this.allocationOwnedElsewhere(allocationId)) return { result: 'owned' };
      const stopped = await this.stopRef(createdRef, allocationId);
      if (stopped.confirmed) return { result: 'retry' };
      const pauseMs = pauses[Math.min(stopAttempt, pauses.length - 1)] ?? 0;
      if (Date.now() + pauseMs + timers.providerStopAttemptMs > stopDeadline) {
        return { result: 'failed', errorName: stopped.errorName, cause: stopped.cause };
      }
      if (stopAttempt === 0) {
        await this.notifySnapshotStartStep(
          allocationId,
          step,
          'Waiting for the failed sandbox to stop'
        );
      }
      await new Promise(resolve => setTimeout(resolve, pauseMs));
    }
  }

  private snapshotStartFailure(
    selection: SnapshotStartSelection | null,
    reason: SnapshotStartFailureReason,
    diagnostic?: SnapshotLaunchFailureDiagnostic
  ): SnapshotStartFailureError {
    if (selection?.source === 'workspace') {
      const since = `Start fresh discards changes since ${new Date(selection.capturedAt).toISOString()}.`;
      const retry = reason === 'transient' ? ' Send a message to retry.' : '';
      const detail = `Could not restore the workspace snapshot.${retry} ${since}`;
      return new SnapshotStartFailureError('workspace', reason, detail, undefined, diagnostic);
    }
    const block =
      selection?.source === 'environment'
        ? environmentSnapshotStartBlock(selection.candidate, selection.buildId, reason)
        : undefined;
    const detail = block?.detail ?? ENVIRONMENT_SNAPSHOT_MESSAGES.startFailed;
    return new SnapshotStartFailureError('environment', reason, detail, block, diagnostic);
  }

  private async failWorkspaceSnapshotStart(
    allocationId: string,
    reason: WorkspaceSnapshotFailureReason,
    detail: string
  ): Promise<void> {
    await this.recordWorkspaceSnapshotRecovery(allocationId, reason);
    await this.notifySnapshotStartStep(allocationId, 'restore', detail);
    await this.failCreationRoutes(
      allocationId,
      false,
      'workspace_setup_failed',
      'workspace_snapshot_start_failed'
    );
  }

  /** End the current launch before retrying with a new allocation and credential. Runs in the queue. */
  private async failPendingWorkspaceRestore(
    state: AllocationState,
    reason: SnapshotStartFailureReason
  ): Promise<boolean> {
    if (state.kind !== 'creating' && state.kind !== 'starting') return false;
    const disk = pendingWorkspaceRestore(this.db, state.allocationId);
    if (!disk) return false;
    if (
      reason === 'transient' &&
      disk.restore.attempt === 1 &&
      (await routeRetryAllowed(this.routeContext(state)))
    ) {
      writeWorkspaceSnapshotAllocation(this.db, {
        ...disk,
        restore: { ...disk.restore, retryAfterStop: true },
      });
      await notifyPreparingRoutes(this.routeContext(state), {
        step: 'restore',
        detail: 'Waiting for the failed sandbox to stop',
      });
    } else {
      await this.failWorkspaceRestoreRoutes(state, disk, reason);
    }
    await this.applyEvent({
      type: 'snapshot-cleanup',
      allocationId: disk.allocationId,
      at: Date.now(),
    });
    return true;
  }

  private async failWorkspaceRestoreRoutes(
    state: AllocationState,
    disk: NonNullable<ReturnType<typeof pendingWorkspaceRestore>>,
    reason: SnapshotStartFailureReason
  ): Promise<void> {
    writeWorkspaceSnapshotAllocation(this.db, {
      ...disk,
      restore: { ...disk.restore, retryAfterStop: undefined },
      recovery: { allocationId: disk.allocationId, reason, failedAt: Date.now() },
    });
    const ctx = this.routeContext(state);
    await notifyPreparingRoutes(ctx, {
      step: 'restore',
      detail: this.snapshotStartFailure(
        { source: 'workspace', capturedAt: disk.restore.selected.capturedAt },
        reason
      ).detail,
    });
    for (const route of await listRoutes(this.db)) {
      if (route.state === 'preparing')
        await failCurrentAttempt(
          ctx,
          route.sessionId,
          route.attemptId,
          'workspace_setup_failed',
          'workspace_snapshot_start_failed',
          'workspace_snapshot_start_failed'
        );
    }
  }

  private async failEnvironmentSnapshotRequired(
    allocationId: string,
    block: EnvironmentSnapshotBlock
  ): Promise<void> {
    await this.notifySnapshotStartStep(allocationId, 'environment_snapshot', block.detail);
    await this.failCreationRoutes(
      allocationId,
      false,
      'workspace_setup_failed',
      'environment_snapshot_required'
    );
    logControlDiagnostic('snapshot_start_blocked', {
      sandboxId: this.sandboxId,
      allocationId,
      source: 'environment',
      failureStage: 'environment_selection',
      reason: block.reason,
      environmentId: block.environmentId,
      buildId: block.buildId ?? undefined,
    });
  }

  private async failEnvironmentSnapshotUnusable(
    allocationId: string,
    error: EnvironmentSnapshotUnusableError
  ): Promise<void> {
    await this.notifySnapshotStartStep(allocationId, 'sandbox_create', error.detail);
    await this.failCreationRoutes(
      allocationId,
      false,
      'workspace_setup_failed',
      'environment_snapshot_required'
    );
    logControlDiagnostic('snapshot_start_blocked', {
      sandboxId: this.sandboxId,
      allocationId,
      source: 'environment',
      failureStage: 'environment_selection',
      reason: error.reason,
      environmentId: error.environmentId,
    });
  }

  private async failSnapshotStart(
    allocationId: string,
    error: SnapshotStartFailureError
  ): Promise<void> {
    if (error.source === 'workspace') {
      await this.recordWorkspaceSnapshotRecovery(allocationId, error.reason);
      await this.notifySnapshotStartStep(allocationId, 'restore', error.detail);
      await this.failCreationRoutes(
        allocationId,
        false,
        'workspace_setup_failed',
        'workspace_snapshot_start_failed'
      );
      return;
    }
    const block = error.environmentBlock ?? {
      reason: 'environment_snapshot_start_failed',
      detail: error.detail,
      environmentId: '',
      buildId: null,
    };
    await this.notifySnapshotStartStep(allocationId, 'environment_snapshot', block.detail);
    await this.failCreationRoutes(
      allocationId,
      false,
      'workspace_setup_failed',
      'environment_snapshot_required'
    );
    logControlDiagnostic('snapshot_start_blocked', {
      sandboxId: this.sandboxId,
      allocationId,
      ...error.diagnostic,
      failureReason: error.diagnostic?.reason,
      reason: block.reason,
      environmentId: block.environmentId,
      buildId: block.buildId ?? undefined,
    });
  }

  /**
   * A wrapper connected while a snapshot launch was in flight, and the provider
   * then reported the image. The preparing routes fail with the snapshot's
   * reason and the allocation stops, so the next start selects the snapshot again
   * instead of continuing on the image. Runs on the serial queue.
   */
  private async failConnectedSnapshotMiss(
    state: AllocationState,
    selection: SnapshotStartSelection,
    reason: SnapshotStartFailureReason
  ): Promise<void> {
    const failure = this.snapshotStartFailure(selection, reason);
    const ctx = this.routeContext(state);
    if (failure.source === 'workspace') {
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (disk?.allocationId === state.allocationId && state.allocationId !== null)
        writeWorkspaceSnapshotAllocation(this.db, {
          ...disk,
          restore: undefined,
          recovery: {
            allocationId: state.allocationId,
            reason,
            failedAt: Date.now(),
          },
        });
    }
    const step = failure.source === 'workspace' ? 'restore' : 'environment_snapshot';
    const detail = failure.environmentBlock?.detail ?? failure.detail;
    await notifyPreparingRoutes(ctx, { step, detail });
    for (const route of await listRoutes(this.db)) {
      if (route.state !== 'preparing') continue;
      await onRouteFailed(
        ctx,
        route.sessionId,
        'workspace_setup_failed',
        failure.source === 'workspace'
          ? 'workspace_snapshot_start_failed'
          : 'environment_snapshot_required',
        true
      );
    }
    await this.applyEvent({
      type: 'stop-requested',
      at: Date.now(),
      reason: 'workspace_setup_failed',
    });
  }

  private async notifySnapshotStartStep(
    allocationId: string,
    step: 'restore' | 'environment_snapshot' | 'sandbox_create',
    detail: string
  ): Promise<void> {
    await this.enqueue(async () => {
      const state = await this.readAllocation();
      if (state.kind !== 'creating' || state.allocationId !== allocationId) return;
      await notifyPreparingRoutes(this.routeContext(state), { step, detail });
    });
  }

  private async recordWorkspaceSnapshotRecovery(
    allocationId: string,
    reason: string
  ): Promise<void> {
    await this.enqueue(async () => {
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (disk?.allocationId !== allocationId) return;
      writeWorkspaceSnapshotAllocation(this.db, {
        ...disk,
        recovery: { allocationId, reason, failedAt: Date.now() },
      });
    });
  }

  private async dispatchCreateFailed(
    allocationId: string,
    retryDeadlineAt?: number,
    launchFailure?: Extract<AllocationEvent, { type: 'create-failed' }>['launchFailure'],
    transientStorage = false
  ): Promise<boolean> {
    const nextAllocationId = crypto.randomUUID();
    // A storage retry must not outlive the attempt the routes still have time
    // in, so its pause is capped at that deadline.
    const routeDeadlineAt = transientStorage ? await pendingRouteDeadlineAt(this.db) : null;
    const event = {
      type: 'create-failed' as const,
      at: Date.now(),
      allocationId,
      nextAllocationId,
      retryAllowed: await this.retryAllowed(),
      retryDeadlineAt: retryDeadlineAt ?? routeDeadlineAt ?? undefined,
      launchFailure,
      transientStorage,
    };
    const next = await this.enqueue(() => this.applyEvent(event));
    return next.kind === 'creating' && next.allocationId === nextAllocationId;
  }

  private async stopRef(
    ref: string,
    allocationId: string | null
  ): Promise<{ confirmed: boolean; errorName: string; cause: string }> {
    let failure: { errorName: string; cause: string } | undefined;
    const result = await withTimeout(
      this.provider.stop(ref, null),
      this.sandboxTimers().providerStopAttemptMs,
      'Sandbox cleanup stop timed out'
    ).catch(error => {
      failure = {
        errorName: error instanceof Error ? diagnosticCause(error.name) : 'unknown',
        cause: error instanceof Error ? diagnosticCause(error.message) : 'unknown',
      };
      return 'retryable' as const;
    });
    logControlDiagnostic('stop_origin', {
      origin: 'cleanup',
      allocationName: this.providerPin?.allocationName ?? this.sandboxId,
      allocationId,
      result,
      ...failure,
    });
    return {
      confirmed: result === 'terminal',
      errorName: failure?.errorName ?? 'none',
      cause: failure?.cause ?? (result === 'terminal' ? 'stop_confirmed' : 'stop_not_confirmed'),
    };
  }

  private async runStop(stopAttempt: number): Promise<void> {
    const state = await this.readAllocation();
    if (state.kind !== 'stopping' || state.stopAttempt !== stopAttempt || state.stopPending) return;
    const intent: ProviderAllocationIntent = {
      intentId: state.allocationId ?? '',
      createdAt: Date.now(),
      allocationName: this.providerPin?.allocationName ?? this.sandboxId,
    };
    let confirmed = false;
    let verifiedStopEpoch: number | undefined;
    try {
      const stop = await this.readWorkspaceStop();
      const retained = this.provider.retainedWorkspace;
      const verifiedDisk = stop.retainedDisk;
      const verified =
        verifiedDisk !== undefined &&
        verifiedDisk.providerRef === state.providerRef &&
        verifiedDisk.allocationId === state.allocationId;
      if (verified) verifiedStopEpoch = stop.epoch;
      const result = await withTimeout(
        verified
          ? (retained?.stopVerified?.(verifiedDisk.providerRef) ??
              Promise.resolve('retryable' as const))
          : this.provider.stop(state.providerRef, intent),
        this.sandboxTimers().providerStopAttemptMs,
        'Sandbox stop timed out'
      );
      confirmed = result === 'terminal';
    } catch {
      confirmed = false;
    }
    logControlDiagnostic('stop_origin', {
      origin: 'ladder',
      allocationName: this.providerPin?.allocationName ?? this.sandboxId,
      allocationId: state.allocationId,
      stopAttempt,
      confirmed,
    });
    await this.enqueue(async () => {
      if (
        verifiedStopEpoch !== undefined &&
        (await this.readWorkspaceStop()).epoch !== verifiedStopEpoch
      )
        return;
      await this.applyEvent({
        type: 'stop-result',
        at: Date.now(),
        allocationId: state.allocationId,
        stopAttempt,
        confirmed,
      });
    });
  }

  /**
   * B10 deletion stop: a bounded provider stop that reports whether the
   * provider confirmed a terminal stop. Runs outside the serial queue.
   */
  private async stopProviderConfirmed(
    providerRef: string | null,
    allocationId: string | null
  ): Promise<boolean> {
    const intent: ProviderAllocationIntent = {
      intentId: allocationId ?? '',
      createdAt: Date.now(),
      allocationName: this.providerPin?.allocationName ?? this.sandboxId,
    };
    try {
      return (
        (await withTimeout(
          this.provider.stop(providerRef, intent),
          this.sandboxTimers().providerStopAttemptMs,
          'Worktree deletion stop timed out'
        )) === 'terminal'
      );
    } catch {
      return false;
    }
  }

  private async revokeWorktreeRoutes(sessionIds: readonly string[]): Promise<void> {
    for (const sessionId of sessionIds) {
      this.notifications.retire(sessionId);
      await deleteRoute(this.db, this.ctx.storage.kv, sessionId);
    }
  }

  private async observeWorktreeRuntime(
    providerRef: string | null
  ): Promise<{ status: 'active' | 'terminal' | 'unknown' }> {
    try {
      return await withTimeout(
        this.provider.observe(providerRef),
        this.sandboxTimers().providerStopAttemptMs,
        'Worktree runtime observation timed out'
      );
    } catch {
      return { status: 'unknown' };
    }
  }

  private workspaceLeaseMs(): number {
    return Math.max(
      this.sandboxTimers().providerLeaseMs,
      leaseAtLeastMs(this.sandboxIdleTimeoutMs(null))
    );
  }

  private async runLease(allocationId?: string | null): Promise<void> {
    const state = await this.readAllocation();
    if (
      state.kind !== 'connected' ||
      state.providerRef === null ||
      (allocationId !== undefined && state.allocationId !== allocationId)
    )
      return;
    if (this.requiresSandboxV1()) {
      const lease = this.ctx.storage.kv.get<WorkspaceProviderLease>(WORKSPACE_PROVIDER_LEASE_KEY);
      if (
        lease?.allocationId === state.allocationId &&
        lease.retryUntil !== undefined &&
        Date.now() < this.workspaceAdmissionCheckAt()
      )
        return;
      await this.recheckWorkspaceLease(state, true);
      return;
    }
    const current = await this.readAllocation();
    if (current.kind !== 'connected' || current.allocationId !== state.allocationId) return;
    const provider = this.provider;
    const ref = state.providerRef;
    const leaseMs = this.sandboxTimers().providerLeaseMs;
    // The connected wrapper proves the sandbox alive. A provider that cannot
    // apply the renewal on this object instance reports it instead of failing;
    // providers without that path renew strictly.
    const renewal = provider.renewConnectedLease
      ? provider.renewConnectedLease(ref, leaseMs)
      : provider.ensureLeaseAtLeast(ref, leaseMs);
    await withTimeout(
      renewal,
      this.sandboxTimers().providerStopAttemptMs,
      'Sandbox lease renewal timed out'
    ).catch(error => {
      logControlDiagnostic(
        'lease_renewal_failed',
        {
          allocationName: this.providerPin?.allocationName ?? this.sandboxId,
          allocationId: state.allocationId,
          errorName: error instanceof Error ? diagnosticCause(error.name) : 'unknown',
          cause: error instanceof Error ? diagnosticCause(error.message) : 'unknown',
        },
        'warn'
      );
    });
  }

  private async runCloseSocket(state: AllocationState): Promise<void> {
    if (state.allocationId === null || state.connectionId === null) return;
    await this.applyEvent({
      type: 'socket-closed',
      at: Date.now(),
      allocationId: state.allocationId,
      connectionId: state.connectionId,
      origin: 'heartbeat_timeout',
    });
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.readAttachment(ws);
      if (
        attachment?.allocationId === state.allocationId &&
        attachment.connectionId === state.connectionId
      ) {
        // A server-side close drops the wrapper without a `webSocketClose`, so
        // settle its outstanding control requests here instead of waiting out
        // the full request timeout.
        this.settlePendingForSocket(
          ws,
          controlRequestFailure('not_ready', WRAPPER_DISCONNECTED, true)
        );
        ws.serializeAttachment({ credential: attachment.credential ?? null });
        try {
          ws.close(1000, 'heartbeat timeout');
        } catch {
          // Socket already closed.
        }
      }
    }
  }

  private async dispatchResult(event: AllocationEvent): Promise<void> {
    await this.enqueue(() => this.applyEvent(event));
  }

  private readAttachment(ws: WebSocket): WrapperSocketAttachment | null {
    const parsed = wrapperSocketAttachmentSchema.safeParse(ws.deserializeAttachment());
    return parsed.success ? parsed.data : null;
  }

  private earliestHelloDeadlineAt(): number | null {
    let earliest: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      const deadline = this.readAttachment(ws)?.helloDeadlineAt;
      if (ws.readyState === WebSocket.OPEN && deadline !== undefined) {
        earliest = Math.min(earliest ?? Infinity, deadline);
      }
    }
    return earliest;
  }

  private expireUnboundSockets(now: number): void {
    for (const ws of this.ctx.getWebSockets()) {
      const deadline = this.readAttachment(ws)?.helloDeadlineAt;
      if (deadline !== undefined && deadline <= now) {
        ws.serializeAttachment({ credential: null });
        ws.close(1008, 'Hello timeout');
      }
    }
  }

  private async readWrapperBillingBlock(state: AllocationState): Promise<boolean> {
    return (await this.provider.isBillingBlocked?.(state.providerRef)) ?? false;
  }

  private async finishHello(
    ws: WebSocket,
    admission: ProviderHelloAdmission,
    decision: ProviderHelloDecision
  ): Promise<void> {
    const { frame, credential } = admission;
    const attachment = this.readAttachment(ws);
    if (ws.readyState !== WebSocket.OPEN || attachment?.connectionId !== undefined) return;
    if (admission.deadlineAt !== undefined && admission.deadlineAt <= Date.now()) {
      this.expireUnboundSockets(Date.now());
      await this.armAlarm(await this.readAllocation());
      return;
    }
    const admittedAllocation = await this.readAllocation();
    if (
      this.provider !== admission.provider ||
      admittedAllocation.providerRef !== admission.providerRef ||
      admittedAllocation.connectionId !== admission.connectionId ||
      attachment?.credential !== credential ||
      attachment?.helloDeadlineAt !== admission.deadlineAt ||
      !(await this.validateAllocationCredential(
        frame.allocationId,
        credential,
        attachment?.runtimeHarness
      ))
    ) {
      ws.close(1008, 'Provider admission changed');
      return;
    }
    if (decision.kind === 'stop') {
      ws.close(1008, 'Provider launch validation failed');
      if (
        decision.reason === 'sandbox_lost' &&
        (await this.failPendingWorkspaceRestore(admittedAllocation, 'transient'))
      )
        return;
      await this.applyEvent({ type: 'provider-failed', at: Date.now(), reason: decision.reason });
      return;
    }
    if (decision.kind === 'retry') {
      ws.close(1013, 'Provider validation is temporarily unavailable');
      return;
    }
    const disk = readWorkspaceSnapshotAllocation(this.db);
    if (
      disk?.allocationId === frame.allocationId &&
      disk.restore !== undefined &&
      (frame.workspaceSnapshots !== true ||
        (disk.restore.confirmation === 'hello' &&
          (disk.restore.retryAfterStop || frame.snapshotRestoreConfirmed !== true)))
    ) {
      logControlDiagnostic('workspace_snapshot_capability', {
        sandboxId: this.sandboxId,
        workspaceId: disk.owner.workspaceId,
        allocationId: frame.allocationId,
        wrapperId: frame.wrapperId,
        advertised: frame.workspaceSnapshots === true,
        accepted: false,
        reason: 'restore_requires_capability',
      });
      this.sendFrame(ws, { type: 'shutdown', reason: 'hello_rejected' });
      ws.close(1008, 'Workspace snapshot capability required');
      if (disk.restore.retryAfterStop) {
        await this.failPendingWorkspaceRestore(admittedAllocation, 'transient');
        return;
      }
      this.ctx.waitUntil(
        this.failWorkspaceSnapshotStart(
          frame.allocationId,
          'unsupported',
          workspaceSnapshotFailureDetail('unsupported')
        )
      );
      return;
    }
    if (
      !acceptRuntimeContract(this.ctx.storage.kv, frame.allocationId, attachment?.runtimeCapability)
    ) {
      this.sendFrame(ws, { type: 'shutdown', reason: 'hello_rejected' });
      ws.close(1008, 'Runtime contract mismatch');
      return;
    }
    if (
      disk?.allocationId === frame.allocationId &&
      disk.restore?.confirmation === 'hello' &&
      !disk.restore.confirmed
    ) {
      writeWorkspaceSnapshotAllocation(this.db, {
        ...disk,
        restore: { ...disk.restore, confirmed: true },
        recovery: undefined,
      });
      logControlDiagnostic('workspace_snapshot_restore', {
        sandboxId: this.sandboxId,
        workspaceId: disk.owner.workspaceId,
        allocationId: frame.allocationId,
        sourceAllocationId: disk.restore.sourceAllocationId,
        reason: 'confirmed',
      });
    }
    const connectionId = crypto.randomUUID();
    if (this.env.RUNTIME_HANDLE_ISSUER === 'uts') {
      const previous = this.ctx.storage.kv.get<{ ordinal: number }>('runtime_proxy_connection');
      this.ctx.storage.kv.put('runtime_proxy_connection', {
        connectionId,
        ordinal: (previous?.ordinal ?? 0) + 1,
      });
    }
    this.releaseBoundSockets(ws, frame.allocationId);
    ws.serializeAttachment({
      credential,
      allocationId: frame.allocationId,
      connectionId,
      wrapperId: frame.wrapperId,
      ...(attachment?.runtimeCapability ? { runtimeCapability: attachment.runtimeCapability } : {}),
      ...(frame.heartbeatAck ? { heartbeatAck: true } : {}),
      ...(frame.workspaceSnapshots ? { workspaceSnapshots: true } : {}),
      ...(frame.redactsNamedSecrets ? { redactsNamedSecrets: true } : {}),
      ...(frame.installsSkillsSh ? { installsSkillsSh: true } : {}),
      ...(frame.startCommands ? { startCommands: true } : {}),
      ...(frame.worktreeGit ? { worktreeGit: true } : {}),
      ...(frame.transferGrants ? { transferGrants: true } : {}),
      ...(frame.previewTunnel ? { previewTunnel: true } : {}),
      ...(frame.supportsGitSigning ? { supportsGitSigning: true } : {}),
      ...(attachment?.workspaceConfiguration ? { workspaceConfiguration: true } : {}),
      ...(attachment?.runtimeInstructions ? { runtimeInstructions: true } : {}),
      ...(attachment?.runtimeWebSearch ? { runtimeWebSearch: true } : {}),
      ...(attachment?.reviewPublication ? { reviewPublication: true } : {}),
      ...(attachment?.cloudWakeups ? { cloudWakeups: true } : {}),
      ...runtimeHarnessField(attachment?.runtimeHarness),
    });
    this.sandboxWrapperSocket = ws;
    logControlDiagnostic('workspace_snapshot_capability', {
      sandboxId: this.sandboxId,
      workspaceId: disk?.owner.workspaceId,
      allocationId: frame.allocationId,
      wrapperId: frame.wrapperId,
      connectionId,
      advertised: frame.workspaceSnapshots === true,
      accepted: frame.workspaceSnapshots === true,
      reason: frame.workspaceSnapshots === true ? 'accepted' : 'not_advertised',
    });
    // Welcome first, then route effects: a re-prepared route resends
    // `session.prepare`, which must not arrive before the welcome.
    this.sendFrame(ws, {
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
      ...(frame.heartbeatAck ? { heartbeatAck: true } : {}),
      ...(frame.workspaceSnapshots ? { workspaceSnapshots: true } : {}),
      ...(frame.sandboxV1 ? { sandboxV1: true } : {}),
      ...(frame.assistantOutcomeSubtype ? { assistantOutcomeSubtype: true } : {}),
      ...(frame.gitFailureEvidence ? { gitFailureEvidence: true } : {}),
    });
    if (frame.processes !== undefined) {
      const reconciliation = reconcileSandboxProcesses(
        this.db,
        frame.processes,
        Date.now(),
        frame.allocationId
      );
      if (
        reconciliation.adopted.length > 0 ||
        reconciliation.lost.length > 0 ||
        reconciliation.exited.length > 0
      ) {
        logControlDiagnostic('sandbox_v1_inventory_reconciled', {
          sandboxId: this.sandboxId,
          adopted: reconciliation.adopted.length,
          lost: reconciliation.lost.length,
          exited: reconciliation.exited.length,
          source: 'hello',
        });
      }
    }
    writeRuntimeIdentity(this.ctx.storage.kv, frame.allocationId, {
      kiloCliVersion: attachment?.kiloCliVersion ?? null,
      wrapperVersion: attachment?.wrapperVersion ?? null,
    });
    await this.applyEvent({
      type: 'hello-accepted',
      at: Date.now(),
      allocationId: frame.allocationId,
      connectionId,
      wrapperId: frame.wrapperId,
    });
    if (this.requiresSandboxV1() && liveSandboxProcesses(this.db).length > 0)
      await this.touchActivity(Date.now());
    // Only after the connection is committed may the DO send frames that can
    // produce an immediate reply (a signal can exit the process).
    this.reconcileWorkspaceProcessSignals(await this.readAllocation());
    await confirmRepositoryLaunch(this.ctx.storage, frame.allocationId);
    if (admittedAllocation.providerRef !== null && this.provider.confirmAdmission) {
      this.ctx.waitUntil(
        this.provider.confirmAdmission(admittedAllocation.providerRef).catch(() => {
          logControlDiagnostic(
            'provider_admission_cleanup_failed',
            { sandboxId: this.sandboxId, allocationId: frame.allocationId },
            'warn'
          );
        })
      );
    }
    return;
  }

  private async handleFrame(
    ws: WebSocket,
    message: string | ArrayBuffer
  ): Promise<ProviderHelloAdmission | void> {
    if (ws.readyState !== WebSocket.OPEN) return;
    const deadline = this.readAttachment(ws)?.helloDeadlineAt;
    if (deadline !== undefined && deadline <= Date.now()) {
      this.expireUnboundSockets(Date.now());
      await this.armAlarm(await this.readAllocation());
      return;
    }
    let parsedMessage: unknown;
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      parsedMessage = JSON.parse(text);
    } catch {
      return;
    }
    if (isLegacyWrapperFrame(parsedMessage)) {
      ws.close(1008, 'Unsupported protocol');
      return;
    }
    if (
      isRecord(parsedMessage) &&
      parsedMessage.type === 'hello' &&
      parsedMessage.protocolVersion !== CONTROL_PLANE_PROTOCOL_VERSION
    ) {
      this.sendFrame(ws, { type: 'shutdown', reason: 'unsupported_protocol_version' });
      ws.close(1008, 'Unsupported protocol');
      return;
    }
    const result = controlPlaneWrapperFrameSchema.safeParse(parsedMessage);
    if (!result.success) return;
    const frame = result.data;
    const attachment = this.readAttachment(ws);

    if (frame.type === 'hello') {
      if (attachment?.connectionId !== undefined || this.pendingProviderHellos.has(ws)) return;
      const credential = typeof attachment?.credential === 'string' ? attachment.credential : null;
      const accepted = await this.validateAllocationCredential(
        frame.allocationId,
        credential,
        attachment?.runtimeHarness
      );
      if (!accepted) {
        this.sendFrame(ws, { type: 'shutdown', reason: 'hello_rejected' });
        ws.close(1008, 'shutdown');
        return;
      }
      if (this.requiresSandboxV1() && frame.sandboxV1 !== true) {
        if (this.workspaceSpec()?.desiredState === 'preparing')
          markWorkspacePrepareFailed(this.db, { error: 'sandbox_runtime_outdated' });
        logControlDiagnostic(
          'sandbox_v1_runtime_outdated',
          { sandboxId: this.sandboxId, wrapperId: frame.wrapperId, reason: 'capability_missing' },
          'warn'
        );
        this.sendFrame(ws, { type: 'shutdown', reason: 'sandbox_runtime_outdated' });
        ws.close(1008, 'sandbox_runtime_outdated');
        return;
      }
      const admittedAllocation = await this.readAllocation();
      this.pendingProviderHellos.add(ws);
      return {
        frame,
        provider: this.provider,
        providerRef: admittedAllocation.providerRef,
        connectionId: admittedAllocation.connectionId,
        credential,
        deadlineAt: attachment?.helloDeadlineAt,
      };
    }

    // Frames from an unbound or superseded socket are ignored: a heartbeat
    // before `hello`, or a late frame from a replaced connection, cannot move
    // the allocation.
    if (
      attachment?.allocationId === undefined ||
      attachment.connectionId === undefined ||
      attachment.wrapperId === undefined
    ) {
      return;
    }

    const currentState = await this.readAllocation();
    const current = connectionMatches(
      currentState,
      attachment.allocationId,
      attachment.connectionId
    );
    const now = Date.now();
    if (current && now - (attachment.billingCheckedAt ?? 0) >= WRAPPER_BILLING_CHECK_MS) {
      const blocked = await withTimeout(
        this.readWrapperBillingBlock(currentState),
        this.billingReadTimeoutMs(),
        'Sandbox billing state read timed out'
      ).catch(() => false);
      if (blocked) {
        await this.applyEvent({ type: 'stop-requested', at: now, reason: 'billing_blocked' });
        this.settlePendingForSocket(
          ws,
          controlRequestFailure('not_ready', WRAPPER_DISCONNECTED, true)
        );
        ws.close(4402, 'Container billing blocked');
        return;
      }
      ws.serializeAttachment({ ...attachment, billingCheckedAt: now });
    }

    if (frame.type === 'heartbeat') {
      const state = currentState;
      if (!connectionMatches(state, attachment.allocationId, attachment.connectionId)) return;
      this.sandboxWrapperSocket = ws;
      const at = Date.now();
      this.reconcileWorkspaceProcessSignals(state);
      if (frame.processes !== undefined) {
        const reconciliation = reconcileSandboxProcesses(
          this.db,
          frame.processes,
          at,
          attachment.allocationId
        );
        if (reconciliation.adopted.length > 0 || reconciliation.lost.length > 0)
          logControlDiagnostic('sandbox_v1_inventory_reconciled', {
            sandboxId: this.sandboxId,
            adopted: reconciliation.adopted.length,
            lost: reconciliation.lost.length,
            exited: reconciliation.exited.length,
            source: 'heartbeat',
          });
      }
      const processBusy = liveSandboxProcesses(this.db).length > 0;
      await this.applyEvent({
        type: 'heartbeat',
        at,
        allocationId: attachment.allocationId,
        connectionId: attachment.connectionId,
        active: frame.active || (this.requiresSandboxV1() && processBusy),
      });
      if (frame.active || frame.workspaceBusy === true || processBusy)
        this.fenceWorkspaceSnapshot(frame.active ? 'active' : 'workspace_busy');
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (
        !frame.active &&
        frame.workspaceBusy !== true &&
        !processBusy &&
        disk?.allocationId === state.allocationId &&
        state.connectionId !== null
      ) {
        writeWorkspaceSnapshotAllocation(this.db, {
          ...disk,
          idleConnectionId: state.connectionId,
        });
      }
      await this.armAlarm(await this.readAllocation());
      if (
        !frame.active &&
        frame.workspaceBusy !== true &&
        !processBusy &&
        state.lastActivityAt !== null &&
        at >= state.lastActivityAt + this.sandboxIdleTimeoutMs(state)
      ) {
        if (this.requiresSandboxV1()) this.ctx.waitUntil(this.startWorkspaceStop(true));
        else
          await this.applyEvent({
            type: 'stop-requested',
            at,
            reason: 'sandbox_stopped',
            trigger: 'idle-heartbeat',
          });
      }
      if (
        attachment.heartbeatAck &&
        connectionMatches(
          await this.readAllocation(),
          attachment.allocationId,
          attachment.connectionId
        ) &&
        ws.readyState === WebSocket.OPEN &&
        this.readAttachment(ws)?.connectionId === attachment.connectionId
      ) {
        this.sendFrame(ws, { type: 'heartbeat_ack' });
      }
      return;
    }

    // Every other frame means only that the socket is alive; the heartbeat
    // persists that liveness. Session frames also drive routes and are forwarded
    // to the session.
    // A superseded socket can stay open (the DO does not close it on
    // `stopping`), so only the current connection may move a route or forward.
    const ctx = this.routeContext(currentState);
    switch (frame.type) {
      case 'sandbox.result': {
        // The process ID also correlates a start acknowledgement that arrives
        // after the waiting RPC is gone. Only the current allocation can confirm it.
        if (
          current &&
          frame.ok &&
          currentState.allocationId !== null &&
          typeof frame.result === 'object' &&
          frame.result !== null &&
          'processId' in frame.result &&
          frame.result.processId === frame.requestId &&
          readSandboxProcess(this.db, frame.requestId)?.allocationGeneration ===
            currentState.allocationId
        ) {
          markSandboxProcessRunning(this.db, frame.requestId, currentState.allocationId);
        }
        if (
          current &&
          frame.ok &&
          currentState.allocationId !== null &&
          acknowledgeSandboxProcessSignal(this.db, frame.requestId, currentState.allocationId)
        ) {
          await this.armAlarm(currentState);
        }
        return;
      }
      case 'sandbox.process.exit': {
        // The wrapper replays retained terminal results as soon as it sees the
        // welcome, which can precede this DO's hello-accepted commit. An exit
        // only mutates the process table, so a frame from the same allocation is
        // accepted; a row from another allocation is ignored.
        if (!current && attachment.allocationId !== currentState.allocationId) return;
        const existing = readSandboxProcess(this.db, frame.processId);
        if (
          existing !== null &&
          existing.allocationGeneration !== null &&
          existing.allocationGeneration !== currentState.allocationId
        )
          return;
        recordSandboxProcessExit(this.db, {
          pid: frame.processId,
          exitCode: frame.exitCode ?? null,
          signal: frame.signal ?? null,
          timedOut: frame.timedOut === true,
          error: frame.error ?? null,
          endedAt: Date.now(),
        });
        const settled = this.sandboxExecOutput.get(frame.processId);
        if (settled !== undefined) {
          settled.droppedBytes = frame.droppedBytes ?? 0;
          settled.withheldBytes = frame.withheldBytes ?? 0;
          settled.outputGaps = frame.outputGaps ?? [];
          settled.settle?.();
        }
        if (current && existing !== null) {
          if (!this.requiresSandboxV1()) await this.touchActivity(Date.now());
          else if (existing.status !== 'exited' && this.workspaceMutable())
            await this.touchWorkspaceActivity(currentState.allocationId);
        }
        logControlDiagnostic('sandbox_v1_process_exited', {
          sandboxId: this.sandboxId,
          processId: frame.processId,
          exitCode: frame.exitCode ?? null,
          timedOut: frame.timedOut === true,
        });
        return;
      }
      case 'session.restore_attempt': {
        if (!current) return;
        const route = await readRoute(this.db, frame.sessionId);
        if (route?.state !== 'preparing') return;
        const { type: _type, ...timings } = frame;
        logControlDiagnostic('snapshot_restore_attempt_finished', {
          ...timings,
          sandboxId: this.sandboxId,
          allocationId: currentState.allocationId,
          attemptId: route.attemptId,
          provider: this.currentProvider(),
          stage: 'wrapper_restore',
          snapshotKind: 'session',
        });
        return;
      }
      case 'session.progress':
        await onRouteProgress(
          ctx,
          frame.sessionId,
          {
            step: frame.step,
            ...(frame.detail === undefined ? {} : { detail: frame.detail }),
          },
          current
        );
        return;
      case 'session.ready':
        if (frame.workspace !== undefined || frame.reviewCheckout !== undefined) {
          logger
            .withFields({
              sessionId: frame.sessionId,
              ...(frame.workspace === undefined ? {} : { workspace: frame.workspace }),
              ...(frame.reviewCheckout ?? {}),
            })
            .info('Control-plane workspace ready');
        }
        // Reconcile credentials for an adopted route that missed a fanout before
        // it is published ready. This handler already runs on the serial queue,
        // so a rotation cannot land between the resend and the transition.
        if (current) {
          await this.ensureRouteCredentialsCurrent(frame.sessionId, currentState);
          await this.captureCommandFailureNote(frame.sessionId, frame.commandFailures);
          markWorkspaceSnapshotPrepared(
            this.db,
            currentState.allocationId,
            await readRoute(this.db, frame.sessionId)
          );
        }
        await onRouteReady(ctx, frame.sessionId, current, frame.reviewCheckout);
        return;
      case 'workspace.capture':
        // Legacy template capture cannot create private session checkpoints.
        if (current) {
          this.trySendFrame(ws, {
            type: 'workspace.captured',
            sessionId: frame.sessionId,
            ok: false,
          });
        }
        return;
      case 'session.failed':
        logger
          .withFields({
            sessionId: frame.sessionId,
            step: frame.step ?? 'unknown',
            reason: frame.reason,
            ...(frame.subtype === undefined ? {} : { subtype: frame.subtype }),
            ...(frame.reviewCheckout ?? {}),
          })
          .warn('Control-plane prepare failed');
        if (frame.reason === 'workspace_setup_failed' && frame.step === 'restore') {
          if (!current) return;
          const route = await readRoute(this.db, frame.sessionId);
          const disk = readWorkspaceSnapshotAllocation(this.db);
          if (
            route?.state === 'preparing' &&
            currentState.allocationId !== null &&
            disk?.allocationId === currentState.allocationId &&
            disk.restore !== undefined
          ) {
            // A wrapper-side tail failure is permanent: the descriptor is kept
            // for an explicit "Start fresh" and this attempt never relaunches
            // from an image.
            writeWorkspaceSnapshotAllocation(this.db, {
              ...disk,
              recovery: {
                allocationId: currentState.allocationId,
                reason: 'workspace_wrapper_failed',
                failedAt: Date.now(),
              },
            });
            if (current) {
              // A retained disk has no capture time; an older descriptor is not its source.
              const capturedAt =
                disk.restore.retained === true
                  ? undefined
                  : readWorkspaceSnapshot(this.db, disk.owner.workspaceId)?.capturedAt;
              await notifyPreparingRoutes(ctx, {
                step: 'restore',
                detail: `Could not restore the workspace snapshot. ${
                  capturedAt === undefined
                    ? 'Start fresh to discard it and start again.'
                    : `Start fresh discards changes since ${new Date(capturedAt).toISOString()}.`
                }`,
              });
            }
            // The wrapper's HEAD read can time out inside the restore step. Keep
            // its specific cause through this handler; the recovery record and
            // the "Start fresh" behavior stay unchanged.
            await onRouteFailed(
              ctx,
              frame.sessionId,
              'workspace_setup_failed',
              frame.subtype === 'commit_read_timeout'
                ? 'commit_read_timeout'
                : 'workspace_snapshot_start_failed',
              current,
              frame.reviewCheckout,
              undefined,
              {
                ...(frame.step === undefined ? {} : { step: frame.step }),
                ...(frame.gitFailure === undefined ? {} : { gitFailure: frame.gitFailure }),
              }
            );
            return;
          }
        }
        await onRouteFailed(
          ctx,
          frame.sessionId,
          frame.reason,
          frame.subtype,
          current,
          frame.reviewCheckout,
          frame.remoteBranchRefCount,
          {
            ...(frame.step === undefined ? {} : { step: frame.step }),
            ...(frame.gitFailure === undefined ? {} : { gitFailure: frame.gitFailure }),
          }
        );
        return;
      case 'session.events':
        this.forwardEvents(frame, current);
        return;
      case 'session.outcome':
        this.forwardOutcome(frame, current);
        return;
      case 'events_dropped':
        if (current) this.notifications.wrapperDropped(frame.dropped);
        return;
      case 'wakeup.request': {
        if (!current) return;
        const route = await readRoute(this.db, frame.sessionId);
        const eligible = route && this.wakeupEligibility(route, ws);
        const owner = route?.credentialSource?.userId;
        const orgId = route?.credentialSource?.orgId;
        const reply = (result: CloudWakeupReply) =>
          this.trySendFrame(ws, { type: 'wakeup.result', requestId: frame.requestId, result });
        if (
          !route ||
          route.state !== 'ready' ||
          route.spec.kiloSessionId !== frame.kiloSessionId ||
          !eligible ||
          orgId == null ||
          owner === undefined
        ) {
          logControlDiagnostic('cloud_wakeup_rejected', {
            sessionId: frame.sessionId,
            reason: 'ineligible_route',
          });
          reply({ ok: false, error: 'Cloud wakeups are unavailable for this chat.' });
          return;
        }
        this.ctx.waitUntil(
          (async () => {
            try {
              const scope = {
                sandboxId: this.sandboxId,
                kiloSessionId: frame.kiloSessionId,
                directory: route.spec.directory,
                capability: eligible,
              };
              const sessionPeer = this.sessionPeerFor(owner, frame.sessionId);
              if (!sessionPeer) throw new Error('Session unavailable');
              if (!sessionPeer.changeWakeup) {
                logControlDiagnostic('cloud_wakeup_rejected', {
                  sessionId: frame.sessionId,
                  reason: 'unsupported_session_peer',
                });
                reply({ ok: false, error: 'The session does not support Cloud wakeups.' });
                return;
              }
              const result = await sessionPeer.changeWakeup(frame.command, scope);
              if (result.ok && result.wakeup.state === 'pending') {
                await this.enqueue(async () => {
                  this.wakeupPolicy().add(frame.sessionId, orgId, result.wakeup);
                  await this.armAlarm(await this.readAllocation());
                });
              }
              reply(result);
            } catch {
              logControlDiagnostic(
                'cloud_wakeup_request_failed',
                { sessionId: frame.sessionId, action: frame.command.action },
                'warn'
              );
              reply({ ok: false, error: 'Could not confirm the Cloud wakeup.' });
            }
          })()
        );
        return;
      }
      case 'history.recent':
        if (current)
          this.ctx.waitUntil(
            serveRecentHistory({
              frame,
              readRoute: sessionId => readRoute(this.db, sessionId),
              readRecent: route => this.workspaceHistoryReader(ws).readRecent(route),
              send: result => this.trySendFrame(ws, result),
            })
          );
        return;
      case 'transfer.grant':
        if (current && attachment.transferGrants === true)
          void readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx).then(
            signingSecret =>
              serveTransferGrant({
                frame,
                sandboxId: this.sandboxId,
                state: currentState,
                signingSecret,
                send: result => this.trySendFrame(ws, result),
              }),
            () =>
              serveTransferGrant({
                frame,
                sandboxId: this.sandboxId,
                state: currentState,
                signingSecret: null,
                send: result => this.trySendFrame(ws, result),
              })
          );
        return;
      case 'history.page':
        // Off the serial queue: a Session DO read must not hold other frames.
        if (current)
          this.ctx.waitUntil(
            serveHistoryPage({
              frame,
              readRoute: sessionId => readRoute(this.db, sessionId),
              authorizeWorkspaceSession: (route, target) =>
                withTimeout(
                  this.workspaceHistoryReader(ws).authorize(route, target),
                  10_000,
                  'Workspace history authorization timed out'
                ),
              session: async sessionId => {
                const owner = await this.requireOwner();
                return owner === null ? null : this.sessionPeerFor(owner, sessionId);
              },
              send: result => this.trySendFrame(ws, result),
            })
          );
        return;
      default:
        return;
    }
  }

  private workspaceHistoryReader(ws: WebSocket) {
    let reader = this.workspaceHistoryReaders.get(ws);
    if (!reader) {
      reader = createWorkspaceHistoryReader((route, target) =>
        readWorkspaceHistorySessions(getPgDb(this.env), route, target)
      );
      this.workspaceHistoryReaders.set(ws, reader);
    }
    return reader;
  }

  private releaseBoundSockets(ws: WebSocket, allocationId: string): void {
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const attachment = this.readAttachment(other);
      if (attachment?.allocationId !== allocationId || attachment.connectionId === undefined)
        continue;
      // A replaced wrapper is about to be closed by `other.close`; settle its
      // outstanding control requests now (the close handler may not run).
      this.settlePendingForSocket(
        other,
        controlRequestFailure('not_ready', WRAPPER_DISCONNECTED, true)
      );
      // The attachment stays: the connectionId fence, not the cleared binding,
      // is what stops a replaced socket's late close from disconnecting.
      try {
        other.close(1000, 'replaced');
      } catch {
        // Socket already closed.
      }
    }
  }

  private async validateAllocationCredential(
    allocationId: string,
    credential: string | null,
    runtimeHarness?: RuntimeHarness,
    diagnosticEvent = 'hello_admission'
  ): Promise<boolean> {
    const state = await this.readAllocation();
    const admission = {
      allocationName: this.providerPin?.allocationName ?? this.sandboxId,
      runtimeHarness,
      allocationKind: state.kind,
      expectedAllocationId: state.allocationId,
      receivedAllocationId: allocationId,
      credentialPresent: credential !== null,
    };
    const reject = (reason: string, extra: ControlDiagnosticFields = {}): boolean => {
      logControlDiagnostic(diagnosticEvent, { ...admission, accepted: false, reason, ...extra });
      return false;
    };
    if (
      PROVIDER_DESCRIPTORS[this.currentProvider()].requiresCustomerCredential &&
      this.providerPin?.byoc === undefined
    )
      return reject('byoc_credential_missing');
    if (state.kind === 'stopped' || state.kind === 'stopping') {
      return reject(`allocation_${state.kind}`);
    }
    if (state.allocationId === null || allocationId !== state.allocationId) {
      return reject('allocation_mismatch');
    }
    if (credential === null) return reject('missing_credential');
    const storedHash = await this.ctx.storage.get<string>(CREDENTIAL_HASH_KEY);
    if (typeof storedHash !== 'string' || storedHash.length === 0) {
      return reject('missing_credential_hash', { credentialHashPresent: false });
    }
    if (!(await sandboxCredentialMatchesHash(credential, storedHash))) {
      return reject('credential_mismatch', { credentialHashPresent: true });
    }
    logControlDiagnostic(diagnosticEvent, { ...admission, accepted: true, reason: 'accepted' });
    return true;
  }

  private sendFrame(ws: WebSocket, frame: ControlPlaneWrapperFrame): void {
    this.trySendFrame(ws, frame);
  }

  private async wrapperLaunchEnv(
    credential: string,
    allocationId: string,
    provider: AgentSandboxProvider
  ): Promise<Record<string, string>> {
    const signingSecret = await withTimeout(
      readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx),
      1_000,
      'Wrapper launch signing secret lookup timed out'
    ).catch(() => null);
    if (!signingSecret) throw new Error('Wrapper launch signing unavailable');
    const launchCredential = mintSandboxLaunchCredential(
      { sandboxId: this.sandboxId, allocationId, credential },
      signingSecret
    );
    const workloadCgroup = (this.env as { CONTROL_WORKLOAD_CGROUP?: unknown })
      .CONTROL_WORKLOAD_CGROUP;
    return {
      ...buildControlWrapperLaunchEnv({
        workerUrl: this.env.WORKER_URL,
        sandboxId: this.sandboxId,
        provider,
        credential: launchCredential,
        sentry: {
          CLOUD_AGENT_SENTRY_DSN: this.env.CLOUD_AGENT_SENTRY_DSN,
          CLOUD_AGENT_SENTRY_ENVIRONMENT: this.env.CLOUD_AGENT_SENTRY_ENVIRONMENT,
        },
        diagnostics: { allocationId, signingSecret },
        ...(typeof workloadCgroup === 'string' ? { workloadCgroup } : {}),
      }),
      [CONTROL_PLANE_ALLOCATION_ID_ENV]: allocationId,
      // Opt-in launch gate: only an opted-in launch gives its wrapper the new
      // subtype, so the fleet can deploy compatible readers first. Worker env
      // bindings are strings; the shared predicate owns the exact `1` check.
      ...(commitReadTimeoutSubtypeEnabled(
        this.env as { CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE?: string }
      )
        ? { [CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV]: '1' }
        : {}),
    };
  }

  private async failCreationRoutes(
    allocationId: string,
    retryable: boolean,
    reason: ControlPlaneFailureReason,
    subtype?: ControlPlaneWorkspaceFailureSubtype,
    billingFailure?: CustomerBillingFailure
  ): Promise<void> {
    await this.enqueue(() =>
      this.failCreationRoutesNow(allocationId, retryable, reason, subtype, billingFailure)
    );
  }

  private async failCreationRoutesNow(
    allocationId: string,
    retryable: boolean,
    reason: ControlPlaneFailureReason,
    subtype?: ControlPlaneWorkspaceFailureSubtype,
    billingFailure?: CustomerBillingFailure
  ): Promise<void> {
    const state = await this.readAllocation();
    if (state.kind !== 'creating' || state.allocationId !== allocationId) return;
    if (!retryable) {
      if (reason === 'container_limit_reached' && this.requiresSandboxV1()) {
        markWorkspacePrepareFailed(this.db, { error: 'quota_exceeded' });
      }
      await clearNativeBillingAdmissionDeadline(this.ctx.storage);
      const pin = this.providerPin;
      const customerFailure: CustomerBillingFailure | undefined =
        billingFailure ??
        (reason === 'billing_unavailable' &&
        pin !== null &&
        providerSupports(pin.provider, 'meteredBilling') &&
        pin.billing
          ? billingFailureFromAdmission(pin.billing.subject, { code: 'meter_unavailable' })
          : undefined);
      for (const route of await listRoutes(this.db)) {
        if (route.state === 'preparing') {
          await failCurrentAttempt(
            this.routeContext(state),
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
        await this.applyEvent({ type: 'stop-requested', at: Date.now(), reason });
        return;
      }
    }
    await this.applyEvent({
      type: 'create-failed',
      at: Date.now(),
      allocationId,
      nextAllocationId: crypto.randomUUID(),
      retryAllowed: retryable && (await this.retryAllowed()),
    });
  }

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

  private createProviderAdapter(pin: StoredProviderPin): ProviderAdapter {
    return createProviderAdapter(pin, {
      env: this.env,
      ctx: this.ctx,
      sandboxId: this.sandboxId,
      operationStorage: this.ctx.storage,
      serializeWorkspaceStorage: run => this.serializeProviderStorage(run),
      persistRuntimeLocator: (allocationName, locator) =>
        this.enqueue(async () => {
          if (
            this.providerPin?.allocationName !== allocationName ||
            JSON.stringify(this.providerPin.byoc) !== JSON.stringify(pin.byoc)
          ) {
            throw new Error('Vercel allocation changed during runtime resolution');
          }
          const resolved = { ...this.providerPin, locator };
          await this.writeProviderPin(resolved);
          this.providerPin = resolved;
        }),
      // Authoritative live grants: read at create and on every credential
      // refresh, never frozen into the adapter at construction.
      readContainedGrants: () => this.activeGrants(Date.now()),
      readAcceptedRuntimeProxyHandles: () =>
        listAcceptedHandleStringsByScopeId(this.ctx.storage, Date.now()),
      getSandboxContainer: id => this.env.SANDBOX_CONTAINERS.getByName(id),
    });
  }

  private async retryAllowed(): Promise<boolean> {
    return routeRetryAllowed(this.routeContext(await this.readAllocation()));
  }

  /** Resume an issued launch without regenerating its credential or startup environment. */
  private async reconcileProviderLaunch(): Promise<void> {
    const reconcile = this.provider.reconcileLaunch?.bind(this.provider);
    if (this.createInFlight || !reconcile) return;
    const state = await this.readAllocation();
    // Re-check after the await: the constructor and alarm paths can both reach this point.
    if (
      this.createInFlight ||
      state.providerRef === null ||
      state.allocationId === null ||
      state.kind === 'stopped' ||
      state.kind === 'stopping'
    )
      return;
    const providerRef = state.providerRef;
    this.createInFlight = true;
    try {
      const decision = await reconcileProviderLaunch(
        () => reconcile(providerRef),
        this.sandboxTimers().providerStopAttemptMs
      );
      if (decision.kind === 'stop') {
        await this.enqueue(async () => {
          const current = await this.readAllocation();
          if (
            current.allocationId === state.allocationId &&
            current.providerRef === state.providerRef &&
            current.kind !== 'stopped' &&
            current.kind !== 'stopping'
          ) {
            if (
              decision.reason === 'sandbox_lost' &&
              (await this.failPendingWorkspaceRestore(current, 'transient'))
            )
              return;
            await this.applyEvent({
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
          { sandboxId: this.sandboxId, allocationId: state.allocationId },
          'warn'
        );
      }
      if (state.kind !== 'creating') return;
      if (decision.kind === 'launched') {
        await this.recordLaunch(state.allocationId, decision.result.startSource);
        await this.dispatchResult({
          type: 'created',
          at: Date.now(),
          allocationId: state.allocationId,
          providerRef: state.providerRef,
        });
      } else if (
        decision.kind === 'absent' ||
        (state.createDeadlineAt !== null && Date.now() >= state.createDeadlineAt)
      ) {
        const cleanup = await this.enqueue(async () => {
          const current = await this.readAllocation();
          return (
            current.allocationId === state.allocationId &&
            (await this.failPendingWorkspaceRestore(current, 'transient'))
          );
        });
        if (cleanup) return;
        await this.stopRef(state.providerRef, state.allocationId);
        await this.dispatchCreateFailed(state.allocationId);
      }
    } finally {
      this.createInFlight = false;
      await this.resumePreparationAfterStop();
    }
  }

  private async readAllocation(): Promise<AllocationState> {
    const row = await this.readAllocationRow();
    return row === null ? initialAllocationState() : rowToState(row);
  }

  private async readAllocationRow(): Promise<AllocationRow | null> {
    const rows = await this.db
      .select()
      .from(allocationTable)
      .where(eq(allocationTable.id, ALLOCATION_ROW_ID));
    return rows[0] ?? null;
  }

  private async writeAllocation(state: AllocationState, previous?: AllocationState): Promise<void> {
    const row = stateToRow(state);
    this.db.transaction(tx => {
      tx.insert(allocationTable)
        .values(row)
        .onConflictDoUpdate({ target: allocationTable.id, set: row })
        .run();
      if (previous !== undefined && previous.allocationId !== state.allocationId) {
        resetRuntimeContract(this.ctx.storage.kv, state.allocationId);
        resetRuntimeIdentity(this.ctx.storage.kv);
        markRuntimeProxyOriginAllocation(this.ctx.storage.kv, state.allocationId);
      }
    });
    if (
      previous?.kind === state.kind &&
      previous.lastActivityAt === state.lastActivityAt &&
      previous.unconfirmedProviderRef === state.unconfirmedProviderRef
    )
      return;
    this.broadcastStatusSnapshots(state);
  }

  private broadcastStatusSnapshots(state: AllocationState): void {
    const sockets = this.ctx.getWebSockets('sandbox-status');
    if (sockets.length === 0) return;
    // The allocation projection is identical for every socket; only the
    // per-workspace snapshot fields differ.
    const snapshot = this.statusSnapshot(state);
    const workspaceStatuses = new Map<string, WorkspaceSnapshotStatus>();
    for (const socket of sockets) {
      const attachment: unknown = socket.deserializeAttachment();
      if (
        typeof attachment === 'object' &&
        attachment !== null &&
        'sessionId' in attachment &&
        typeof attachment.sessionId === 'string'
      ) {
        if (!this.statusSocketMayReceive(socket, attachment)) {
          continue;
        }
        const parsed = workspaceSnapshotIdentitySchema.safeParse(
          'identity' in attachment ? attachment.identity : null
        );
        const identity = parsed.success ? parsed.data : null;
        const key =
          identity === null
            ? ''
            : [
                identity.sandboxId,
                identity.userId,
                identity.workspaceId,
                identity.directory,
                identity.orgId ?? '',
              ].join('\0');
        let workspaceStatus = workspaceStatuses.get(key);
        if (workspaceStatus === undefined) {
          workspaceStatus = workspaceSnapshotStatus(this.db, identity);
          workspaceStatuses.set(key, workspaceStatus);
        }
        this.sendStatusSnapshotData(socket, attachment.sessionId, snapshot, workspaceStatus);
      }
    }
  }

  /**
   * Whether a sandbox-status socket may receive this snapshot. A due UTS
   * recheck holds the frame and resolves in the background (snapshots are
   * periodic); a revoked or expired authorization closes the socket.
   */
  private statusSocketMayReceive(socket: WebSocket, attachment: Record<string, unknown>): boolean {
    if (!('utsSid' in attachment)) return true;
    const parsedState = utsSocketLivenessSchema.safeParse(attachment);
    if (!parsedState.success) {
      closeWebSocketQuietly(socket, 1008, 'Invalid session');
      return false;
    }
    const state = parsedState.data;
    if (state.utsSid === undefined) return true;
    const now = Date.now();
    if (utsSocketAuthorizationExpired(state, now)) {
      closeWebSocketQuietly(socket, 1008, 'Session expired');
      return false;
    }
    if (!utsSocketRecheckDue(state, now)) return true;
    if (statusUtsRechecks.has(socket)) return false;
    const pending = revalidateUtsSocket(socket, state, record =>
      checkUtsSocketRevocation(this.env, promise => this.ctx.waitUntil(promise), record)
    ).then(async allowed => {
      if (!allowed) return;
      const sessionId = typeof attachment.sessionId === 'string' ? attachment.sessionId : undefined;
      if (sessionId !== undefined) {
        const parsed = workspaceSnapshotIdentitySchema.safeParse(
          'identity' in attachment ? attachment.identity : null
        );
        const allocation = await this.readAllocation();
        if (utsSocketAuthorizationExpired(state, Date.now())) {
          closeWebSocketQuietly(socket, 1008, 'Session expired');
          return;
        }
        if (socket.readyState === WebSocket.OPEN) {
          this.sendStatusSnapshot(
            socket,
            sessionId,
            allocation,
            parsed.success ? parsed.data : null
          );
        }
      }
    });
    statusUtsRechecks.set(socket, pending);
    this.ctx.waitUntil(
      pending
        .finally(() => statusUtsRechecks.delete(socket))
        .catch(error => {
          logger
            .withFields({ error: error instanceof Error ? error.name : typeof error })
            .error('Sandbox status recheck failed');
        })
    );
    return false;
  }

  private statusSnapshot(state: AllocationState): SandboxStatusSnapshot {
    return projectAllocationStatusSnapshot({
      allocation: {
        ...state,
        provider: this.currentProvider(),
        configuration: this.providerPin?.configuration ?? null,
      },
      observedAt: Date.now(),
      inactivityTimeoutMs: this.sandboxIdleTimeoutMs(state),
      runtimeIdentity: readRuntimeIdentity(this.ctx.storage.kv, state.allocationId),
    });
  }

  private sendStatusSnapshot(
    socket: WebSocket,
    sessionId: string,
    state: AllocationState,
    identity: WorkspaceSnapshotIdentity | null
  ): void {
    this.sendStatusSnapshotData(
      socket,
      sessionId,
      this.statusSnapshot(state),
      workspaceSnapshotStatus(this.db, identity)
    );
  }

  private sendStatusSnapshotData(
    socket: WebSocket,
    sessionId: string,
    snapshot: SandboxStatusSnapshot,
    workspaceStatus: WorkspaceSnapshotStatus
  ): void {
    const payload = { ...snapshot, ...workspaceStatus };
    try {
      socket.send(
        JSON.stringify({
          eventId: 0,
          executionId: '',
          sessionId,
          streamEventType: 'cloud.sandbox.status',
          timestamp: new Date(payload.observedAt).toISOString(),
          data: payload,
        })
      );
    } catch {
      socket.close(1011, 'Status delivery failed');
    }
  }

  private isStatusSocket(socket: WebSocket): boolean {
    const attachment: unknown = socket.deserializeAttachment();
    return (
      typeof attachment === 'object' &&
      attachment !== null &&
      'kind' in attachment &&
      attachment.kind === 'sandbox-status'
    );
  }

  private async readProviderPin(): Promise<StoredProviderPin | null> {
    const rows = await this.db
      .select({ pin: allocationTable.provider_pin })
      .from(allocationTable)
      .where(eq(allocationTable.id, ALLOCATION_ROW_ID));
    const raw = rows[0]?.pin;
    if (typeof raw !== 'string') return null;
    let pin: StoredProviderPin;
    try {
      pin = JSON.parse(raw) as StoredProviderPin;
    } catch {
      return null;
    }
    if (!z.boolean().optional().safeParse(pin.egressAudit).success) {
      throw new ProviderCreationError('invalid_configuration');
    }
    if (pin.egressAllowlist !== undefined) {
      pin.egressAllowlist = nativeEgressAllowlistSchema.parse(pin.egressAllowlist);
    }
    pin.networkSecretHosts = awsStackProxyGrantSchema.shape.networkSecretHosts.parse(
      pin.networkSecretHosts
    );
    const request: EgressRequest = {
      egressMode: pin.egressAllowlist === undefined ? undefined : 'allowlist',
      egressAudit: pin.egressAudit,
    };
    if (!this.egressRequestAllowed(pin.provider, pin.sandboxKind, request)) {
      throw new ProviderCreationError('invalid_configuration');
    }
    return pin;
  }

  private async writeProviderPin(pin: StoredProviderPin): Promise<void> {
    await this.db
      .update(allocationTable)
      .set({ provider_pin: JSON.stringify(pin) })
      .where(eq(allocationTable.id, ALLOCATION_ROW_ID));
  }

  private workspaceArtifactFence(
    state: AllocationState,
    identity: WorkspaceArtifactIdentity
  ): 'ok' | 'stale' | 'not_connected' {
    if (
      identity.sandboxId !== this.sandboxId ||
      state.allocationId !== identity.allocationId ||
      state.wrapperId !== identity.wrapperInstanceId
    ) {
      return 'stale';
    }
    if (state.kind === 'connected') return 'ok';
    // A socket close keeps the allocation and wrapper identity, so a reconnect
    // with the same identity is transient rather than a replacement.
    if (state.kind === 'disconnected') return 'not_connected';
    return 'stale';
  }

  private nextWorkspaceArtifactOrphanSweepAt(): number | null {
    if (this.env.WORKSPACE_ARTIFACTS_BUCKET === undefined) return null;
    const earliest = this.workspaceArtifacts.earliestOrphanAt();
    if (earliest === null) return null;
    return Math.max(
      Date.now() + WORKSPACE_ARTIFACT_ORPHAN_SWEEP_DELAY_MS,
      earliest + WORKSPACE_ARTIFACT_RESERVATION_TTL_MS
    );
  }

  private async scheduleWorkspaceArtifactOrphanSweepIfNeeded(): Promise<void> {
    if (this.nextWorkspaceArtifactOrphanSweepAt() !== null) {
      await this.scheduleWorkspaceArtifactOrphanSweep();
    }
  }

  private async scheduleWorkspaceArtifactOrphanSweep(): Promise<void> {
    // An upload must not push an earlier pending sweep alarm later.
    const sweepAt = this.nextWorkspaceArtifactOrphanSweepAt();
    const existing = await this.ctx.storage.getAlarm();
    if (sweepAt !== null && existing !== null && existing <= sweepAt) return;
    await this.armAlarm(await this.readAllocation());
  }

  async queueV1ReplayArtifactExpiry(input: {
    worktreeId: string;
    rowId: string;
    claimToken: string;
    expiresAt: number;
  }): Promise<string> {
    await this.initialized;
    return this.enqueue(async () => {
      const workspace = this.requireLiveWorkspace();
      if (
        !isSandboxV1Workspace(workspace) ||
        workspace.workspaceId !== input.worktreeId ||
        !z.uuid().safeParse(input.rowId).success ||
        !z.uuid().safeParse(input.claimToken).success ||
        !Number.isFinite(input.expiresAt)
      ) {
        throw new Error('Invalid sandbox replay artifact');
      }
      const key = `v1-idempotency/${input.worktreeId}/${input.rowId}/${input.claimToken}.json`;
      this.workspaceArtifacts.queueReplayArtifact(key, input.expiresAt);
      await this.scheduleWorkspaceArtifactOrphanSweepIfNeeded();
      return key;
    });
  }

  private async clearWorkspaceArtifactsForDeletion(): Promise<void> {
    const workspace = this.workspaceSpec();
    if (workspace?.desiredState === 'deleted') {
      deleteSandboxProcesses(this.db);
      if (isSandboxV1Workspace(workspace)) {
        this.workspaceArtifacts.expireReplayArtifacts(`v1-idempotency/${workspace.workspaceId}/`);
      }
    }
    this.workspaceArtifacts.clear();
    await this.scheduleWorkspaceArtifactOrphanSweep();
  }

  private async sweepWorkspaceArtifactOrphans(): Promise<void> {
    const bucket = this.env.WORKSPACE_ARTIFACTS_BUCKET;
    if (bucket === undefined) return;
    const keys = await this.enqueue(async () =>
      this.workspaceArtifacts.claimOrphans(WORKSPACE_ARTIFACT_ORPHAN_SWEEP_BATCH, Date.now())
    );
    if (keys.length === 0) return;
    try {
      await bucket.delete(keys);
    } catch {
      await this.scheduleWorkspaceArtifactOrphanSweep();
      return;
    }
    await this.enqueue(async () => this.workspaceArtifacts.removeOrphans(keys));
    await this.scheduleWorkspaceArtifactOrphanSweepIfNeeded();
  }

  /**
   * The allocation-owned alarm instant. A create attempt in flight owns the
   * create deadline: its own result consumes that deadline. While that attempt
   * still runs (its snapshot retry stop can extend it for minutes), an expired
   * deadline must not re-arm the alarm, or every re-arm fires immediately. The
   * attempt's own bound is the backstop instead.
   */
  private allocationAlarmAt(state: AllocationState): number | null {
    const workspaceOwned = this.requiresSandboxV1() && this.workspaceMutable();
    if (workspaceOwned && this.workspaceComputeIsDurable() && state.kind === 'disconnected') {
      const reconnectAt = this.workspaceReconnectAt(state);
      return reconnectAt !== null && this.workspaceStopFlight !== null
        ? Date.now() + this.sandboxTimers().providerStopAttemptMs
        : reconnectAt;
    }
    const idleMs = workspaceOwned ? this.sandboxIdleTimeoutMs(state) : this.sandboxTimers().idleMs;
    if (workspaceOwned && state.kind === 'connected') {
      const heartbeatAt =
        state.lastFrameAt === null
          ? Infinity
          : state.lastFrameAt + this.sandboxTimers().heartbeatMs;
      const idleAt =
        state.lastActivityAt === null || this.workspaceStopFlight !== null
          ? Infinity
          : state.lastActivityAt + idleMs > Date.now()
            ? state.lastActivityAt + idleMs
            : Date.now() + ALARM_FAILURE_BACKOFF_MS;
      // Wrapper heartbeats can keep postponing the liveness deadline.
      const next = Math.min(heartbeatAt, idleAt, this.workspaceAdmissionCheckAt());
      return Number.isFinite(next) ? next : null;
    }
    const at = nextAllocationAlarmAt(state, { ...this.sandboxTimers(), idleMs });
    if (at === null || at > Date.now()) return at;
    return this.createInFlight && state.kind === 'creating'
      ? Date.now() + this.sandboxTimers().providerCreateMs
      : at;
  }

  /**
   * The earliest instant the allocation owns, or null when it owns none. One
   * owner computes it, so every writer arms from the same candidates.
   */
  private async alarmCandidates(
    state: AllocationState
  ): Promise<AlarmCandidate<SandboxAlarmObligation>[]> {
    // The one alarm is the earliest of the allocation timers and the route
    // preparation deadlines, so a hung wrapper's route cannot outlive its
    // preparation attempt.
    const allocationAt = this.allocationAlarmAt(state);
    const deadline = await providerDeadline(this.provider, state);
    const routeAt = await earliestRouteDeadlineAt(this.db);
    const renewalAt = nextCredentialRenewalAt(
      await listRoutes(this.db),
      this.sandboxTimers().credentialGrantReissueBelowMs,
      this.credentialRenewalRetryAt
    );
    // Pending work must survive loss of the in-memory launch continuation.
    const retryAt =
      state.kind === 'stopped' &&
      routeAt !== null &&
      (await routeRetryAllowed(this.routeContext(state)))
        ? Date.now() + this.sandboxTimers().providerCreateRetryMs
        : null;
    const disk = readWorkspaceSnapshotAllocation(this.db);
    const snapshotRoutes = disk === undefined ? [] : liveWorkspaceRoutes(await listRoutes(this.db));
    const workspaceOwned = isSandboxV1Workspace(this.workspaceSpec());
    const snapshotSocket = this.boundWrapperSocket(state);
    let snapshotAt: number | null = null;
    let snapshotReason: string;
    if (!this.provider.workspaceSnapshots?.capture) snapshotReason = 'no_live_capture';
    else if (this.workspaceSnapshotCapturePending) snapshotReason = 'capture_pending';
    else if (this.pendingControlRequests.size !== 0) snapshotReason = 'control_pending';
    else if (state.kind !== 'connected') snapshotReason = 'not_connected';
    else if (state.lastActivityAt === null) snapshotReason = 'no_activity';
    else if (disk === undefined) snapshotReason = 'untracked';
    else if (disk.allocationId !== state.allocationId) snapshotReason = 'allocation_mismatch';
    else if (disk.idleConnectionId !== state.connectionId)
      snapshotReason = 'idle_connection_mismatch';
    else if (snapshotRoutes.length === 0 && !workspaceOwned) snapshotReason = 'no_routes';
    else if (snapshotRoutes.some(route => route.state !== 'ready'))
      snapshotReason = 'route_not_ready';
    else if (
      !workspaceSnapshotRoutesEligible(snapshotRoutes, route =>
        this.workspaceSnapshotRouteEligible(route)
      )
    )
      snapshotReason = 'route_ineligible';
    else if (snapshotSocket === null) snapshotReason = 'no_socket';
    else if (!this.workspaceCaptureCapable(snapshotSocket)) snapshotReason = 'not_capable';
    else if (disk.attemptedIdleAt === workspaceSnapshotIdleAt(state, disk))
      snapshotReason = 'already_attempted';
    else {
      snapshotReason = 'scheduled';
      snapshotAt = workspaceSnapshotIdleAt(state, disk) + this.snapshotIdleForWakeup();
    }
    logControlDiagnostic(
      'workspace_snapshot_schedule',
      {
        sandboxId: this.sandboxId,
        workspaceId: disk?.owner.workspaceId,
        allocationId: state.allocationId,
        reason: snapshotReason,
        snapshotAt,
      },
      'info',
      { coalesceIdentity: `workspace_snapshot_schedule:${this.sandboxId}` }
    );
    const admissionAt =
      state.kind === 'creating' && providerSupports(this.currentProvider(), 'meteredBilling')
        ? await storedNativeBillingAdmissionDeadlineAt(
            this.ctx.storage,
            await listRoutes(this.db),
            state.allocationId
          )
        : undefined;
    const readyRetry =
      this.env.RUNTIME_HANDLE_ISSUER === 'uts' && state.kind === 'connected'
        ? this.ctx.storage.kv.get<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY)
        : undefined;
    const readyRetryAt =
      readyRetry !== undefined && readyRetry.connectionId === state.connectionId
        ? this.readyRuntimeRetryFlight === readyRetry.connectionId
          ? Math.max(readyRetry.at, Date.now() + READY_RUNTIME_RETRY_MS)
          : readyRetry.at
        : null;
    return [
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.providerDeadline],
        at: deadline?.at ?? null,
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.billingAdmissionDeadline],
        at: admissionAt ?? null,
      },
      {
        // The create, first-connect and tick deadlines all live on the
        // allocation; any failed handler for one must back off this instant.
        obligations: [
          SANDBOX_ALARM_OBLIGATIONS.allocationTick,
          SANDBOX_ALARM_OBLIGATIONS.workspaceRestoreDeadline,
          SANDBOX_ALARM_OBLIGATIONS.providerDeadline,
        ],
        at: allocationAt,
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.expiredRoutes],
        at: routeAt,
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.renewRouteGrants],
        at: renewalAt,
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.readyRuntimeRefresh],
        at: readyRetryAt,
      },
      { obligations: [SANDBOX_ALARM_OBLIGATIONS.routeRetry], at: retryAt },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceSnapshotCapture],
        at: snapshotAt,
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceDeletion],
        at: (await this.workspaceDeletionPending(this.workspaceSpec()))
          ? (this.ctx.storage.kv.get<number>(WORKSPACE_DELETION_RETRY_AT_KEY) ??
            Date.now() + ALARM_FAILURE_BACKOFF_MS)
          : null,
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.retainedWorkspaceDeletion],
        at: firstAlarmAt(
          this.retainedWorkspaceDeletion()?.retryAt ?? null,
          this.retainedWorkspaceRelease()?.retryAt ?? null
        ),
      },
      {
        // `expireUnboundSockets` consumes the wrapper hello deadlines.
        obligations: [SANDBOX_ALARM_OBLIGATIONS.expireUnboundSockets],
        at: this.earliestHelloDeadlineAt(),
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.redispatchWorkspaceStops],
        at: this.earliestPendingWorkspaceStopAt(),
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceArtifactSweep],
        at: this.nextWorkspaceArtifactOrphanSweepAt(),
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.workspacePrepareDeadline],
        at: workspacePrepareDeadlineAt(this.workspaceSpec()),
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.workspaceProcessSignals],
        at: this.nextWorkspaceProcessSignalAt(),
      },
      {
        obligations: [SANDBOX_ALARM_OBLIGATIONS.workspacePrepareGrant],
        at: readWorkspacePrepareGrant(this.db)?.expiresAt ?? null,
      },
    ];
  }

  private utsSocketAlarmAt(): number | null {
    return nextUtsSocketAlarm(this.ctx.getWebSockets('sandbox-status'));
  }

  private async maintenanceAlarmAt(
    state: AllocationState,
    now = Date.now()
  ): Promise<number | null> {
    return nextAlarmAfterFailure(await this.alarmCandidates(state), this.alarmBackoffUntil, now);
  }

  private async armAlarm(state: AllocationState): Promise<void> {
    const now = Date.now();
    pruneExpiredBackoff(this.alarmBackoffUntil, now);
    const maintenanceAt = await this.maintenanceAlarmAt(state, now);
    const at = firstAlarmAt(maintenanceAt, this.utsSocketAlarmAt());
    // Each write replaces the pending alarm, and a replacement that lands while
    // that alarm is due cancels its delivery. Keep an instant that is due or
    // earlier than the computed one, and advance only to an earlier urgent
    // instant. `getAlarm` is null inside the handler, so its re-arm still runs.
    const existing = await this.ctx.storage.getAlarm();
    const previous = this.ctx.storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
    const keepEarlier =
      existing !== null && at !== null && (existing <= at || existing <= Date.now());
    saveMaintenanceAlarmAt(
      this.ctx.storage,
      keepEarlier
        ? firstAlarmAt(previous === undefined ? existing : previous, maintenanceAt)
        : maintenanceAt
    );
    if (at === null) {
      if (existing !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    if (keepEarlier) return;
    await this.ctx.storage.setAlarm(at);
    logAlarmSchedule({
      entrypoint: 'SandboxControl',
      objectName: this.sandboxId,
      source: 'arm',
      alarmAt: at,
      replacedAt: existing,
    });
  }

  private sandboxTimers(): SandboxTimers {
    return resolveControlPlaneTimers(this.env as unknown as Record<string, string | undefined>)
      .sandbox;
  }

  /**
   * Bounds the stored-policy read inside the wrapper's heartbeat
   * acknowledgement deadline. The read runs on the serial queue, so a read that
   * outlived the deadline would hold back the acknowledgement the wrapper
   * watchdog waits for and reconnect a healthy socket. Half the deadline leaves
   * room for the queued acknowledgement itself; a timed-out read stays
   * non-enforcing and is retried on the next cadence.
   */
  private billingReadTimeoutMs(): number {
    const timers = resolveControlPlaneTimers(
      this.env as unknown as Record<string, string | undefined>
    );
    return Math.max(
      1,
      Math.min(
        timers.sandbox.providerStopAttemptMs,
        Math.floor(timers.wrapper.heartbeatAckTimeoutMs / 2)
      )
    );
  }

  // ---------------------------------------------------------------------------
  // Workspace-first runtime (`sandbox_v1`): a sandbox can exist with no chat.
  // ---------------------------------------------------------------------------

  private workspaceSpec(): WorkspaceSpecRecord | null {
    return readWorkspaceSpec(this.db);
  }

  /**
   * The workspace snapshot identity. A zero-chat workspace has no route, so the
   * persisted workspace spec owns the identity; routes remain the fallback for a
   * legacy workspace written before the spec table existed.
   */
  private snapshotOwner(routes: RouteRecord[]): WorkspaceSnapshotIdentity | null {
    return (
      workspaceSpecSnapshotOwner(this.sandboxId, this.workspaceSpec()) ??
      workspaceSnapshotOwner(this.sandboxId, routes)
    );
  }

  /** Persists the admitted placement for a workspace that may have no chat. */
  async adoptWorkspace(input: {
    workspaceId: string;
    contract: 'sandbox_v1' | 'legacy_chat_workspace';
    origin: string | null;
    spec: WorkspaceSpecPayload;
  }): Promise<{ specRevision: number; spec: WorkspaceSpecPayload }> {
    await this.initialized;
    const parsed = workspaceSpecPayloadSchema.parse(input.spec);
    await this.initializeOwner(parsed.owner.userId);
    return this.enqueue(async () => {
      if (!this.workspaceMutable()) throw new Error('The workspace is deleted');
      if (
        parsed.directory !==
        this.workspaceDirectory(input.workspaceId, parsed.owner, parsed.environment)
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

  /**
   * The directory a workspace owns. A workspace created from an environment uses
   * the layout that environment's build and snapshot use; every other workspace
   * keeps the worktree path derived from its identity.
   */
  private workspaceDirectory(
    workspaceId: string,
    owner: { userId: string; orgId: string | null },
    environment: SessionEnvironmentReference | null
  ): string {
    if (environment !== null) {
      return environmentWorkspaceDirectory({
        sessionDirectory: ISOLATED_CONTAINER_WORKSPACE_PATH,
        environment,
      });
    }
    return getWorktreeWorkspacePath(
      owner.orgId ?? undefined,
      owner.userId,
      workspaceId as Parameters<typeof getWorktreeWorkspacePath>[2]
    );
  }

  /**
   * Points a process at the workspace root. The wrapper confines `cwd` to the
   * workspace; the DO rejects an explicit path that leaves it before the frame.
   */
  private workspaceCwd(input: string | undefined, directory: string): string | undefined {
    if (input === undefined) return undefined;
    const root = directory.replace(/\/+$/, '');
    if (input === root || input === '/workspace' || input === '/') return undefined;
    const relative =
      input.startsWith(`${root}/`) && root !== ''
        ? input.slice(root.length + 1)
        : input.startsWith('/workspace/')
          ? input.slice('/workspace/'.length)
          : input;
    const segments = relative.split('/').filter(Boolean);
    if (
      relative.startsWith('/') ||
      relative.includes('\0') ||
      relative.includes('\\') ||
      relative.length > 1024 ||
      segments.length > 64 ||
      segments.some(segment => segment === '.' || segment === '..')
    )
      throw new Error('The working directory is outside the workspace');
    return segments.length === 0 ? undefined : segments.join('/');
  }

  private async boundSandboxSocket(): Promise<WebSocket | null> {
    const state = await this.readAllocation();
    return this.boundWrapperSocket(state);
  }

  /**
   * One `sandbox.*` request to the wrapper. The reply is resolved on the raw
   * socket path, so the caller awaits it outside the serial queue.
   */
  private async requestSandbox(
    frame: ControlPlaneSandboxRequestFrame,
    timeoutMs: number = CONTROL_PLANE_REQUEST_TIMEOUT_MS,
    onWrapperReply?: () => void
  ): Promise<ControlPlaneControlResult> {
    await this.initialized;
    const expected = await this.readAllocation();
    const generation = this.workspaceSpec()?.allocationGeneration;
    const handoff = await this.enqueue(() =>
      this.beginWrapperControlRequest(
        frame,
        timeoutMs,
        undefined,
        (state, socket) => {
          const workspace = this.workspaceSpec();
          if (workspace?.desiredState === 'deleted') return 'workspace_deleted';
          if (
            this.requiresSandboxV1() &&
            (workspace?.desiredState !== 'ready' || workspace.allocationGeneration !== generation)
          )
            return 'workspace_not_ready';
          if (
            state.allocationId !== expected.allocationId ||
            state.connectionId !== expected.connectionId
          )
            return 'connection_changed';
          if (this.workspaceStopFlight !== null) return 'workspace_stopping';
          if (frame.type === 'sandbox.process.start') {
            const record = readSandboxProcess(this.db, frame.processId);
            if (record?.status !== 'starting' || record.allocationGeneration !== state.allocationId)
              return 'allocation_changed';
            this.fenceWorkspaceSnapshot('process_start');
          }
          if (
            frame.type === 'sandbox.file.write.begin' ||
            frame.type === 'sandbox.file.write.end' ||
            (frame.type === 'sandbox.file.op' && frame.op !== 'read' && frame.op !== 'list')
          )
            this.fenceWorkspaceSnapshot('file_mutation');
          if (
            frame.type === 'sandbox.file.write.end' &&
            this.workspaceUploads.get(frame.requestId) !== socket
          )
            return 'connection_changed';
          if (frame.type === 'sandbox.file.write.begin')
            this.workspaceUploads.set(frame.requestId, socket);
        },
        onWrapperReply
      )
    );
    if ('error' in handoff) {
      if (frame.type === 'sandbox.file.write.end' || frame.type === 'sandbox.file.write.begin')
        this.workspaceUploads.delete(frame.requestId);
      return handoff.error;
    }
    if (frame.type === 'sandbox.file.write.begin') {
      const reply = await handoff.promise;
      if (!reply.ok) this.workspaceUploads.delete(frame.requestId);
      return reply;
    }
    if (frame.type === 'sandbox.file.write.end') this.workspaceUploads.delete(frame.requestId);
    const result = await handoff.promise;
    if (
      result.ok &&
      this.requiresSandboxV1() &&
      (frame.type === 'sandbox.file.write.end' ||
        (frame.type === 'sandbox.file.op' && frame.op !== 'read' && frame.op !== 'list'))
    ) {
      await this.enqueue(async () => {
        const state = await this.readAllocation();
        const workspace = this.workspaceSpec();
        if (
          workspace?.desiredState === 'ready' &&
          workspace.allocationGeneration === generation &&
          state.allocationId === expected.allocationId &&
          state.connectionId === expected.connectionId
        ) {
          await this.touchWorkspaceActivity(state.allocationId);
        }
      });
    }
    return result;
  }

  /**
   * The placement the workspace owns. Every launch path (adopt, prepare, wake,
   * status) resolves it from this record, so waking a BYOC workspace cannot
   * replace its stored provider with the default pool.
   */
  private workspacePlacementInput(): EnsureAllocationInput {
    const workspace = this.workspaceSpec();
    if (workspace === null || !isSandboxV1Workspace(workspace)) return {};
    const placement = workspace.spec.placement;
    const payer = workspace.spec.payer;
    const owner = workspace.spec.owner;
    const binding =
      workspace.spec.providerBinding === null
        ? null
        : SandboxProviderBindingSchema.safeParse(workspace.spec.providerBinding);
    if (binding !== null && !binding.success)
      throw new Error('The workspace provider binding is invalid');
    const bound = binding?.success === true ? binding.data : null;
    const requiredProvider = internalWorkspaceProvider(workspace.spec.provider);
    if (bound?.kind === 'cloudflare') throw new Error('The workspace provider binding is retired');
    if (bound?.kind === 'vercel' && bound.source.kind !== 'byoc')
      throw new Error('The workspace provider binding is retired');
    if (bound !== null && bound.kind !== requiredProvider)
      throw new Error('The workspace provider binding conflicts with its provider');
    const placementProvider =
      placement.provider === undefined ? undefined : internalWorkspaceProvider(placement.provider);
    if (placementProvider !== undefined && placementProvider !== requiredProvider)
      throw new Error('The workspace placement conflicts with its provider');
    const provider = requiredProvider;
    const sandboxKind = placement.sandboxKind;
    const allocationName = placement.allocationName;
    const source = bound !== null && 'source' in bound ? bound.source : undefined;
    if (source !== undefined && source.kind !== 'byoc')
      throw new Error('The workspace provider binding is retired');
    const allocation = sandboxAllocationSchema.parse(workspace.spec.allocation);
    const normalized = normalizeSandboxAllocation(allocation);
    if (getSandboxAllocationProvider(normalized) !== provider)
      throw new Error('The workspace allocation conflicts with its provider');
    const derivedConfiguration = sandboxProviderConfigurationSchema.parse(
      provider === 'cloudflare-containers'
        ? { provider, instance: getSandboxAllocationInstance(normalized) }
        : provider === 'aws-ec2'
          ? { provider, instanceType: getAwsEc2AllocationInstanceType(normalized) }
          : { provider, resources: getSandboxAllocationResources(normalized) }
    );
    if (
      placement.configuration !== undefined &&
      JSON.stringify(sandboxProviderConfigurationSchema.parse(placement.configuration)) !==
        JSON.stringify(derivedConfiguration)
    )
      throw new Error('The workspace placement configuration conflicts with its allocation');
    const byoc = source ?? placement.byoc;
    const locator = placement.locator;
    return {
      provider,
      ...(allocationName === undefined ? {} : { allocationName }),
      ...(sandboxKind === undefined ? {} : { sandboxKind }),
      ...(byoc === undefined ? {} : { byoc: byoc as ByocVercelSource }),
      configuration: derivedConfiguration,
      ...(locator === undefined ? {} : { locator: locator as VercelProviderLocator }),
      ...(placement.egressMode === undefined ? {} : { egressMode: placement.egressMode }),
      ...(placement.egressAllowlist === undefined
        ? {}
        : { egressAllowlist: placement.egressAllowlist }),
      ...(placement.egressAudit === undefined ? {} : { egressAudit: placement.egressAudit }),
      billing: buildWorkspaceSandboxBillingInput({
        sandboxId: this.sandboxId as SandboxBillingInput['sandboxId'],
        workspaceId: workspace.workspaceId,
        subject: { type: payer.type, id: payer.id },
        actor: { type: 'user', id: owner.userId },
        origin: 'sandbox-v1',
        ...(sandboxKind === undefined ? {} : { sandboxKind }),
      }),
    };
  }

  /**
   * Checks a caller's ensure input against the workspace placement. The stored
   * record owns every launch decision: a caller field that differs, or that the
   * record does not carry, is refused instead of merged.
   */
  private mergeWorkspaceEnsure(input: EnsureAllocationInput | undefined): EnsureAllocationInput {
    const base = this.workspacePlacementInput();
    if (input === undefined) return base;
    const conflict = (field: string): never => {
      logControlDiagnostic(
        'sandbox_v1_placement_conflict',
        { sandboxId: this.sandboxId, workspaceId: this.workspaceSpec()?.workspaceId, field },
        'warn'
      );
      throw new Error('The sandbox placement conflicts with the workspace record');
    };
    const differs = (left: unknown, right: unknown): boolean =>
      left !== undefined && right !== undefined && JSON.stringify(left) !== JSON.stringify(right);
    if (differs(base.provider, input.provider)) conflict('provider');
    if (differs(base.sandboxKind, input.sandboxKind)) conflict('sandboxKind');
    if (differs(base.allocationName, input.allocationName)) conflict('allocationName');
    if (differs(base.configuration, input.configuration)) conflict('configuration');
    if (differs(base.byoc, input.byoc)) conflict('byoc');
    if (differs(base.locator, input.locator)) conflict('locator');
    if (differs(base.egressMode, input.egressMode)) conflict('egressMode');
    if (differs(base.egressAllowlist, input.egressAllowlist)) conflict('egressAllowlist');
    if (differs(base.egressAudit, input.egressAudit)) conflict('egressAudit');
    // The stored placement owns every launch decision. A caller field the
    // record does not carry is still a new decision, so it is refused rather
    // than merged: a chat may attach, not re-place.
    for (const field of [
      'provider',
      'sandboxKind',
      'allocationName',
      'configuration',
      'byoc',
      'locator',
      'egressMode',
      'egressAllowlist',
      'egressAudit',
    ] as const) {
      if (input[field] !== undefined && base[field] === undefined) conflict(field);
    }
    return base;
  }

  private workspaceMutable(): boolean {
    return this.workspaceSpec()?.desiredState !== 'deleted';
  }

  private requireLiveWorkspace(): WorkspaceSpecRecord {
    const workspace = this.workspaceSpec();
    if (workspace === null) throw new Error('The workspace has no persisted spec');
    if (workspace.desiredState === 'deleted') throw new Error('The workspace is deleted');
    return workspace;
  }

  /**
   * The two-phase workspace preparation. It adopts the placement, starts
   * compute, journals the attempt, and dispatches `sandbox.prepare` when the
   * wrapper binds. It returns at once with the generation; the caller polls the
   * workspace record for `ready` or `failed`, matching the public `202`.
   */
  async prepareWorkspaceSandbox(input: {
    ensure?: EnsureAllocationInput;
    spec: SandboxPrepareSpec;
    credentials?: SandboxPrepareCredentials;
  }): Promise<{ state: 'preparing'; generation: string; specRevision: number }> {
    await this.initialized;
    const spec = sandboxPrepareSpecSchema.parse(input.spec);
    const credentials = sandboxPrepareCredentialsSchema.optional().parse(input.credentials);
    validateWorkspaceGitUrls(spec);
    if (spec.workspaceSnapshot !== undefined || spec.retainedAllocationId !== undefined)
      throw new Error('The preparation spec must not carry disk provenance');
    const workspace = this.requireLiveWorkspace();
    if (spec.sessionId !== `workspace_${workspace.workspaceId.slice('worktree_'.length)}`)
      throw new Error('The preparation session does not match the workspace');
    if (workspace.workspaceId !== spec.workspaceId)
      throw new Error('The workspace spec names another workspace');
    if (spec.directory !== workspace.spec.directory) {
      logControlDiagnostic('sandbox_v1_prepare_refused', {
        sandboxId: this.sandboxId,
        workspaceId: workspace.workspaceId,
        reason: 'directory_mismatch',
      });
      throw new Error('The workspace directory does not match its record');
    }
    if (
      spec.mode !== workspace.spec.mode ||
      spec.specRevision !== workspace.specRevision ||
      (spec.environmentSetupCommandCount ?? 0) !== workspace.spec.environmentSetupCommandCount
    )
      throw new Error('The preparation does not match the workspace spec');
    const previous =
      workspace.prepareSpecJson === null
        ? null
        : parsePersistedPrepareSpec(workspace.prepareSpecJson);
    if (
      previous !== null &&
      JSON.stringify(workspaceGitUrls(spec)) !== JSON.stringify(workspaceGitUrls(previous))
    ) {
      throw new Error('The preparation repository does not match the workspace spec');
    }
    if (workspace.spec.repositories.length) {
      const names =
        spec.roots?.map(root => root.repoFullName) ??
        (spec.git === undefined
          ? []
          : [new URL(spec.git.url).pathname.slice(1).replace(/\.git$/, '')]);
      if (
        JSON.stringify(names) !==
        JSON.stringify(workspace.spec.repositories.map(repo => repo.fullName))
      )
        throw new Error('The preparation repository does not match the workspace spec');
    } else if (workspaceGitUrls(spec).length > 0) {
      throw new Error('The workspace has no admitted repository');
    }
    const allocation = await this.readAllocation();
    if (
      allocation.kind === 'stopping' ||
      (this.requiresSandboxV1() && allocation.unconfirmedProviderRef !== null)
    )
      throw new Error('The workspace is stopping');
    if (allocation.kind === 'stopped' && !workspaceCloneCredentialsAvailable(spec, credentials)) {
      let restorable: boolean;
      try {
        restorable = await this.workspaceDiskCanRestore(workspace);
      } catch (error) {
        // The release started after the wake's early check: report the retryable
        // pending disk, not a fresh-credential error.
        if (error instanceof ProviderCreationError && error.code === 'stopping')
          throw this.diskRecoveryPendingFailure();
        throw error;
      }
      if (!restorable) throw new Error('The workspace needs a fresh Git credential to start');
    }
    const ensure = this.mergeWorkspaceEnsure(input.ensure);
    const secretError = networkSecretProviderError(
      ensure.provider ?? this.currentProvider(),
      credentials?.networkSecrets
    );
    if (secretError !== null) throw new Error(secretError);
    const generation = crypto.randomUUID();
    const deadlineAt = Date.now() + this.sandboxTimers().routePreparationMs;
    if (credentials !== undefined && credentials.sessionId !== spec.sessionId)
      throw new Error('The preparation credential names another workspace identity');
    if (credentials?.expiresAt !== undefined && credentials.expiresAt <= Date.now())
      throw new Error('The preparation credential has expired');
    // The persisted input carries no env and no credentials: a wake re-prepare
    // uses the restored disk and the stamp, never a secret.
    const persisted = JSON.stringify({
      ...spec,
      env: undefined,
      ...(spec.git === undefined ? {} : { git: { ...spec.git, token: undefined } }),
      workspaceSnapshot: undefined,
    });
    const attempt = await this.enqueue(async () => {
      const current = this.requireLiveWorkspace();
      const state = await this.readAllocation();
      if (
        this.workspaceStopFlight !== null ||
        state.kind === 'stopping' ||
        (this.requiresSandboxV1() && state.unconfirmedProviderRef !== null)
      )
        throw new Error('The workspace is stopping');
      if (
        current.specRevision !== spec.specRevision ||
        (current.prepareSpecJson !== workspace.prepareSpecJson &&
          current.prepareSpecJson !== persisted)
      )
        throw new Error('The preparation was superseded');
      // The release can commit between the wake's early check and this
      // admission. Report the retryable disk state instead of recording an
      // attempt that the create gate is about to refuse.
      if (this.retainedWorkspaceRelease()?.startedAt !== undefined)
        throw this.diskRecoveryPendingFailure();
      this.fenceWorkspaceSnapshot('preparation');
      if (credentials !== undefined) {
        const now = Date.now();
        const expiresAt = Math.min(
          credentials.expiresAt ?? Infinity,
          now + this.sandboxTimers().credentialGrantMs
        );
        if (expiresAt <= now) throw new Error('The preparation credential has expired');
        this.ctx.storage.transactionSync(() => {
          const grants = replaceWorkspaceNetworkSecretGrants(this.db, {
            workspaceId: workspace.workspaceId,
            sandboxId: this.sandboxId,
            secrets: credentials.networkSecrets,
            excludedUrls:
              Object.keys(credentials.networkSecrets ?? {}).length === 0
                ? []
                : [...networkSecretInfrastructureUrls(this.env), ...workspaceGitUrls(spec)],
          });
          const pinnedHosts =
            this.currentProvider() === 'aws-ec2'
              ? (this.providerPin?.networkSecretHosts ?? [])
              : this.providerPin?.egressAllowlist;
          if (
            state.kind !== 'stopped' &&
            pinnedHosts !== undefined &&
            grants.some(grant => grant.allowedHosts.some(host => !pinnedHosts.includes(host)))
          )
            throw new Error('The new network secret hosts require a workspace restart');
          issueWorkspacePrepareGrant(this.db, {
            workspaceId: workspace.workspaceId,
            gitHost: safeGitHost(spec.git?.url),
            networkSecretNames: Object.keys(credentials.networkSecrets ?? {}),
            issuedAt: now,
            expiresAt,
          });
        });
      }
      recordWorkspacePrepareSpec(this.db, persisted);
      const record = beginWorkspacePrepare(this.db, {
        allocationGeneration: generation,
        deadlineAt,
      });
      logControlDiagnostic('sandbox_v1_prepare_started', {
        sandboxId: this.sandboxId,
        workspaceId: workspace.workspaceId,
        mode: workspace.spec.mode,
        attempt: record?.prepareAttempt ?? 0,
        specRevision: workspace.specRevision,
      });
      if (record === null) throw new Error('The preparation was superseded');
      this.workspacePrepareFlight = {
        attempt: record.prepareAttempt,
        generation,
        cloneAuthorizedUntil: workspaceCloneCredentialsAvailable(spec, credentials)
          ? Math.min(
              credentials?.expiresAt ?? Infinity,
              Date.now() + this.sandboxTimers().credentialGrantMs
            )
          : 0,
      };
      await this.armAlarm(state);
      return record.prepareAttempt;
    });
    if ((await this.readAllocation()).kind === 'stopped') {
      try {
        await this.ensureAllocation(ensure);
      } catch (error) {
        if (this.workspacePrepareFlight?.generation === generation)
          this.workspacePrepareFlight = null;
        await this.enqueue(async () => {
          failWorkspacePrepare(this.db, {
            attempt,
            allocationGeneration: generation,
            error: error instanceof V1Failure ? error.code : 'provider_admission_failed',
          });
          await this.armAlarm(await this.readAllocation());
        });
        throw error;
      }
    }
    this.startSandboxPrepare({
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
  private startSandboxPrepare(input: {
    spec: SandboxPrepareSpec;
    credentials?: SandboxPrepareCredentials;
    generation: string;
    attempt: number;
    deadlineAt: number;
    workspaceId: string;
  }): void {
    this.ctx.waitUntil(
      this.runSandboxPrepare(input).finally(() => {
        if (this.workspacePrepareFlight?.attempt === input.attempt)
          this.workspacePrepareFlight = null;
      })
    );
  }

  /**
   * The preparation frame a workspace-owned launch receives: the granted
   * network-secret aliases (names only) and the provider-confirmed snapshot
   * provenance of the disk this allocation started from.
   */
  private async workspacePrepareSpecWithProvenance(
    spec: SandboxPrepareSpec,
    workspaceId: string
  ): Promise<SandboxPrepareSpec> {
    const grants = this.workspaceNetworkSecretAuthority()?.grants ?? [];
    const env =
      grants.length === 0 ? spec.env : { ...(spec.env ?? {}), ...networkSecretEnvironment(grants) };
    const disk = readWorkspaceSnapshotAllocation(this.db);
    const state = await this.readAllocation();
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

  private async runSandboxPrepare(input: {
    spec: SandboxPrepareSpec;
    credentials?: SandboxPrepareCredentials;
    generation: string;
    attempt: number;
    deadlineAt: number;
    workspaceId: string;
  }): Promise<void> {
    const fail = async (reason: string, error?: ControlPlaneRequestError) => {
      await this.enqueue(async () =>
        failWorkspacePrepare(this.db, {
          attempt: input.attempt,
          allocationGeneration: input.generation,
          error: reason,
        })
      );
      logControlDiagnostic(
        'sandbox_v1_prepare_failed',
        { sandboxId: this.sandboxId, workspaceId: input.workspaceId, reason },
        'warn'
      );
      if (error !== undefined) {
        logControlDiagnostic('sandbox_v1_prepare_error', {
          sandboxId: this.sandboxId,
          workspaceId: input.workspaceId,
          code: error.code,
          retryable: error.retryable,
        });
      }
    };
    const socket = await this.waitForWrapperSocket(input.deadlineAt);
    if (socket === null) {
      await fail('sandbox_start_timeout');
      return;
    }
    const attachment = this.readAttachment(socket);
    const prepared = await this.workspacePrepareSpecWithProvenance(input.spec, input.workspaceId);
    const handoff = await this.enqueue(() =>
      this.beginWrapperControlRequest(
        {
          type: 'sandbox.prepare',
          requestId: crypto.randomUUID(),
          spec: prepared,
          ...(input.credentials === undefined ? {} : { credentials: input.credentials }),
        },
        Math.max(1, input.deadlineAt - Date.now()),
        undefined,
        (state, currentSocket) => {
          const current = this.workspaceSpec();
          if (
            current?.desiredState !== 'preparing' ||
            current.workspaceId !== input.workspaceId ||
            current.specRevision !== input.spec.specRevision ||
            current.prepareAttempt !== input.attempt ||
            current.allocationGeneration !== input.generation ||
            this.workspaceStopFlight !== null
          )
            return 'prepare_superseded';
          if (Date.now() >= input.deadlineAt) return 'prepare_timeout';
          if (
            attachment?.allocationId !== state.allocationId ||
            attachment?.connectionId !== state.connectionId ||
            currentSocket !== socket
          )
            return 'connection_changed';
          const grant = readWorkspacePrepareGrant(this.db);
          if (input.credentials !== undefined && workspacePrepareGrantExpired(grant, Date.now()))
            return 'credential_expired';
          this.fenceWorkspaceSnapshot('preparation');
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
    const record = await this.enqueue(async () => {
      const state = await this.readAllocation();
      if (
        this.boundWrapperSocket(state) !== socket ||
        state.connectionId !== attachment?.connectionId ||
        state.allocationId !== attachment?.allocationId ||
        Date.now() >= input.deadlineAt
      )
        return null;
      const completed = completeWorkspacePrepare(this.db, {
        attempt: input.attempt,
        allocationGeneration: input.generation,
        setupExecuted: parsed.data.setupExecuted,
      });
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (
        completed !== null &&
        disk?.allocationId === state.allocationId &&
        disk.owner.workspaceId === completed.workspaceId
      )
        writeWorkspaceSnapshotAllocation(this.db, { ...disk, prepared: true });
      if (completed !== null) await this.touchWorkspaceActivity(state.allocationId);
      return completed;
    });
    if (record === null) {
      await fail('prepare_superseded');
      return;
    }
    logControlDiagnostic('sandbox_v1_prepare_finished', {
      sandboxId: this.sandboxId,
      workspaceId: input.workspaceId,
      outcome: parsed.data.outcome,
      setupExecuted: parsed.data.setupExecuted,
      attempt: input.attempt,
      specRevision: record?.specRevision ?? input.spec.specRevision,
    });
  }

  /** Marks an expired preparation failed, unless its dispatch is still running. */
  private reconcileWorkspacePrepareDeadline(): void {
    const workspace = this.workspaceSpec();
    const deadline = workspacePrepareDeadlineAt(workspace);
    if (deadline === null || workspace === null || Date.now() < deadline) return;
    if (
      this.workspacePrepareFlight !== null &&
      this.workspacePrepareFlight.attempt === workspace.prepareAttempt
    )
      return;
    failWorkspacePrepare(this.db, {
      attempt: workspace.prepareAttempt,
      allocationGeneration: workspace.allocationGeneration ?? '',
      error: 'prepare_timeout',
    });
    logControlDiagnostic(
      'sandbox_v1_prepare_failed',
      { sandboxId: this.sandboxId, workspaceId: workspace.workspaceId, reason: 'prepare_timeout' },
      'warn'
    );
  }

  /** Drops an expired setup/Git grant and records why a retry needs new input. */
  private expireWorkspacePrepareGrant(): void {
    const grant = readWorkspacePrepareGrant(this.db);
    if (grant === null || !workspacePrepareGrantExpired(grant, Date.now())) return;
    revokeWorkspacePrepareGrant(this.db);
    deleteWorkspaceNetworkSecretGrants(this.db, grant.workspaceId);
    logControlDiagnostic('workspace_credential_expired', {
      sandboxId: this.sandboxId,
      workspaceId: grant.workspaceId,
      reason: 'credential_grant_expired',
    });
  }

  private nextWorkspaceProcessSignalAt(): number | null {
    const pending = liveSandboxProcesses(this.db).filter(
      record => record.pendingSignal !== null && record.status === 'running'
    );
    if (pending.length === 0) return null;
    const expiries = pending
      .map(record => record.pendingSignalExpiresAt)
      .filter((value): value is number => value !== null);
    return expiries.length === 0 ? Date.now() + 10_000 : Math.min(...expiries);
  }

  /**
   * Delivers a signal whose first dispatch may have been interrupted, and
   * clears one whose delivery window expired. A reconnect or heartbeat calls
   * this, so an eviction cannot leave a stop request undelivered.
   */
  private reconcileWorkspaceProcessSignals(state: AllocationState): void {
    if (!this.workspaceMutable() || this.workspaceStopFlight !== null) return;
    const socket = this.boundWrapperSocket(state);
    const now = Date.now();
    for (const record of pendingSandboxProcessSignals(this.db)) {
      if (record.pendingSignal === null) continue;
      if (
        (record.status !== 'running' && record.status !== 'starting') ||
        (record.allocationGeneration !== null && record.allocationGeneration !== state.allocationId)
      ) {
        clearSandboxProcessSignal(this.db, record.pid);
        continue;
      }
      if (record.pendingSignalExpiresAt !== null && record.pendingSignalExpiresAt <= now) {
        clearSandboxProcessSignal(this.db, record.pid);
        logControlDiagnostic('sandbox_v1_signal_expired', {
          sandboxId: this.sandboxId,
          processId: record.pid,
          signal: record.pendingSignal,
        });
        continue;
      }
      if (socket !== null && socket.readyState === WebSocket.OPEN && state.allocationId !== null) {
        const requestId = record.pendingSignalRequestId ?? crypto.randomUUID();
        if (record.pendingSignalRequestId === null) {
          recordSandboxProcessSignal(this.db, {
            pid: record.pid,
            signal: record.pendingSignal,
            expiresAt: record.pendingSignalExpiresAt ?? now + 30_000,
            allocationId: state.allocationId,
            requestId,
          });
        }
        this.trySendFrame(socket, {
          type: 'sandbox.process.signal',
          requestId,
          processId: record.pid,
          signal: record.pendingSignal as 'TERM' | 'KILL' | 'INT',
        });
        logControlDiagnostic('sandbox_v1_signal_redelivered', {
          sandboxId: this.sandboxId,
          processId: record.pid,
          signal: record.pendingSignal,
        });
      }
    }
  }

  /** The provider name the durable deletion journal records for this sandbox. */
  private providerForLocation(): 'cloudflare' | 'cloudflare-containers' | 'vercel' | 'aws' {
    const provider = this.currentProvider();
    return provider === 'aws-ec2' ? 'aws' : provider;
  }

  private workspaceComputeIsDurable(): boolean {
    return (
      this.provider.workspaceSnapshots !== undefined ||
      this.provider.retainedWorkspace !== undefined
    );
  }

  private async commitWorkspaceStop(retainedDisk?: WorkspaceStop['retainedDisk']): Promise<void> {
    abandonSandboxProcesses(this.db);
    markWorkspaceStopped(this.db);
    const stop = await this.readWorkspaceStop();
    await this.writeWorkspaceStop({
      ...stop,
      epoch: stop.epoch + 1,
      at: Date.now(),
      ...(retainedDisk === undefined ? {} : { retainedDisk }),
    });
    await this.applyEvent({ type: 'stop-requested', at: Date.now(), reason: 'sandbox_stopped' });
  }

  private async quiesceWorkspaceLeaseStop(allocationId: string): Promise<void> {
    const signalled = await this.enqueue(async () => {
      const state = await this.readAllocation();
      if (state.kind !== 'connected' || state.allocationId !== allocationId) return false;
      const socket = this.boundWrapperSocket(state);
      if (socket === null) return false;
      const processes = liveSandboxProcesses(this.db).filter(
        process =>
          process.allocationGeneration === null || process.allocationGeneration === allocationId
      );
      for (const process of processes) {
        this.trySendFrame(socket, {
          type: 'sandbox.process.signal',
          requestId: crypto.randomUUID(),
          processId: process.pid,
          signal: 'KILL',
        });
      }
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (disk?.allocationId === allocationId && disk.idleConnectionId === state.connectionId)
        return processes.length > 0;
      const routes = liveWorkspaceRoutes(await listRoutes(this.db));
      for (const route of routes) {
        await this.dispatchToWrapper(
          { type: 'session.abort', sessionId: route.sessionId },
          allocationId
        );
      }
      return processes.length > 0 || routes.length > 0;
    });
    if (!signalled) return;

    // Allow the wrapper to quiesce chats and processes and report an idle heartbeat.
    // Leave the rest of the lease margin for the disk-verified stop.
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const state = await this.readAllocation();
      if (state.kind !== 'connected' || state.allocationId !== allocationId) return;
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (
        liveSandboxProcesses(this.db).length === 0 &&
        (!this.workspaceComputeIsDurable() ||
          (disk?.allocationId === allocationId && disk.idleConnectionId === state.connectionId))
      )
        return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  /** The stop fence covers capture, its confirmation and the stopping transition. */
  private async captureAndStopWorkspace(
    idle: boolean,
    expiredReconnect?: AllocationState,
    leaseStopAllocationId?: string
  ): Promise<boolean | 'retry-verification'> {
    if (leaseStopAllocationId !== undefined)
      await this.quiesceWorkspaceLeaseStop(leaseStopAllocationId);
    const admission = await this.enqueue(async () => {
      const state = await this.readAllocation();
      const workspace = this.workspaceSpec();
      if (
        !workspace ||
        workspace.desiredState === 'deleted' ||
        (expiredReconnect !== undefined &&
          !this.sameDisconnectedWorkspace(state, expiredReconnect)) ||
        (leaseStopAllocationId !== undefined && state.allocationId !== leaseStopAllocationId)
      )
        return { kind: 'refused' as const };
      if (state.unconfirmedProviderRef !== null) {
        if (
          idle ||
          expiredReconnect !== undefined ||
          !this.provider.retainedWorkspace?.stopVerified
        )
          return { kind: 'refused' as const };
        const stop = await this.readWorkspaceStop();
        const disk = stop.retainedDisk;
        const current = readWorkspaceSnapshotAllocation(this.db);
        if (
          state.kind !== 'stopped' ||
          disk?.providerRef !== state.unconfirmedProviderRef ||
          current?.allocationId !== disk.allocationId ||
          current.owner.workspaceId !== workspace.workspaceId ||
          current.owner.directory !== workspace.spec.directory
        )
          return { kind: 'refused' as const };
        const at = Date.now();
        // A late result from the old stop ladder must not settle this retry.
        await this.writeWorkspaceStop({ ...stop, epoch: stop.epoch + 1, at });
        await this.applyEvent({ type: 'resume-verified-stop', at, ...disk });
        return { kind: 'stopped' as const };
      }
      if (state.kind === 'stopped' || state.kind === 'stopping')
        return { kind: 'stopped' as const };
      if (idle && !this.workspaceIdleDue(state, Date.now())) return { kind: 'refused' as const };
      if (!this.workspaceComputeIsDurable()) {
        await this.commitWorkspaceStop();
        return { kind: 'stopped' as const };
      }
      // Before a wrapper connects, a new allocation has not been opened for writes.
      if (
        (state.kind === 'creating' || state.kind === 'starting') &&
        workspace.desiredState === 'preparing' &&
        state.providerRef === null &&
        !this.pendingControlRequests.size &&
        readWorkspaceSnapshotAllocation(this.db)?.prepared !== true
      ) {
        await this.commitWorkspaceStop();
        return { kind: 'stopped' as const };
      }
      if (
        state.providerRef !== null &&
        !idle &&
        ((state.kind === 'disconnected' &&
          (state.lastFrameAt === null ||
            Date.now() >= state.lastFrameAt + this.sandboxTimers().reconnectMs)) ||
          (state.kind === 'connected' &&
            workspace.desiredState === 'stopped' &&
            workspace.lastError !== null &&
            this.pendingControlRequests.size === 0 &&
            this.workspaceUploads.size === 0))
      )
        return { kind: 'verify' as const, state, workspace };
      if (
        state.kind !== 'connected' ||
        state.providerRef === null ||
        liveSandboxProcesses(this.db).length > 0 ||
        this.pendingControlRequests.size > 0 ||
        this.workspaceUploads.size > 0 ||
        workspace.desiredState !== 'ready'
      )
        return { kind: 'refused' as const };
      this.workspaceSnapshotCapturePending?.abort();
      return { kind: 'capture' as const, state, workspace };
    });
    if (admission.kind === 'verify')
      return this.stopWithExistingWorkspaceDisk(admission.state, admission.workspace);
    if (admission.kind !== 'capture') return admission.kind === 'stopped';
    const { state: expected, workspace } = admission;
    const current = async () => {
      const state = await this.readAllocation();
      const socket = this.boundWrapperSocket(state);
      const disk = readWorkspaceSnapshotAllocation(this.db);
      return {
        state,
        routes: await listRoutes(this.db),
        capable:
          socket !== null &&
          state.allocationId === expected.allocationId &&
          state.connectionId === expected.connectionId &&
          this.workspaceMutable() &&
          disk?.allocationId === state.allocationId &&
          disk.prepared === true &&
          disk.owner.workspaceId === workspace.workspaceId &&
          disk.idleConnectionId === state.connectionId &&
          liveSandboxProcesses(this.db).length === 0 &&
          this.pendingControlRequests.size === 0 &&
          this.workspaceUploads.size === 0 &&
          (!idle || this.workspaceIdleDue(state, Date.now())) &&
          this.workspaceCaptureCapable(socket),
      };
    };
    const provider = this.provider.workspaceSnapshots;
    if (provider?.capture !== undefined) {
      return (
        (await captureIdleWorkspaceSnapshot({
          db: this.db,
          sandboxId: this.sandboxId,
          provider,
          idleMs: 0,
          stopCapture: true,
          allowNoRoutes: true,
          enqueue: operation => this.enqueue(operation),
          eligible: route => this.workspaceSnapshotRouteEligible(route),
          stored: () => this.commitWorkspaceStop(),
          read: current,
        })) === 'stored'
      );
    }
    // EC2 stops the instance with its attached disk. Verify the exact retained
    // root and recheck the wrapper's idle fence before allowing that stop.
    const retainedWorkspace = this.provider.retainedWorkspace;
    if (
      retainedWorkspace?.verifyCurrentDisk === undefined ||
      retainedWorkspace.stopVerified === undefined ||
      expected.providerRef === null
    )
      return false;
    const before = await this.enqueue(current);
    const disk = readWorkspaceSnapshotAllocation(this.db);
    if (!before.capable || disk === undefined) return false;
    const ref = expected.providerRef;
    if ((await this.verifyRetainedWorkspaceDisk(ref)) !== true) return false;
    return this.enqueue(async () => {
      const after = await current();
      const latest = readWorkspaceSnapshotAllocation(this.db);
      if (
        !after.capable ||
        after.state.lastActivityAt !== before.state.lastActivityAt ||
        disk.invalidationGeneration !== latest?.invalidationGeneration
      )
        return false;
      await this.commitWorkspaceStop({ providerRef: ref, allocationId: disk.allocationId });
      return true;
    });
  }

  private sameDisconnectedWorkspace(state: AllocationState, expected: AllocationState): boolean {
    return (
      state.kind === 'disconnected' &&
      state.allocationId === expected.allocationId &&
      state.providerRef === expected.providerRef &&
      state.connectionId === expected.connectionId &&
      state.lastFrameAt === expected.lastFrameAt
    );
  }

  private workspaceReconnectRetry(state: AllocationState): WorkspaceReconnectRetry | undefined {
    const retry = this.ctx.storage.kv.get<WorkspaceReconnectRetry>(WORKSPACE_RECONNECT_RETRY_KEY);
    if (
      retry?.allocationId === state.allocationId &&
      retry.connectionId === state.connectionId &&
      retry.providerRef === state.providerRef &&
      retry.lastFrameAt === state.lastFrameAt
    )
      return retry;
    return undefined;
  }

  private workspaceReconnectAt(state: AllocationState): number | null {
    if (state.lastFrameAt === null) return null;
    return Math.max(
      state.lastFrameAt + this.sandboxTimers().reconnectMs,
      this.workspaceReconnectRetry(state)?.nextAt ?? 0
    );
  }

  private async verifyRetainedWorkspaceDisk(ref: string): Promise<boolean | 'retry-verification'> {
    const retained = this.provider.retainedWorkspace;
    if (!retained?.verifyCurrentDisk || !retained.stopVerified) return false;
    let timedOut = false;
    try {
      return await withTimeout(
        retained.verifyCurrentDisk(ref),
        this.sandboxTimers().providerStopAttemptMs,
        'Workspace disk verification timed out',
        () => {
          timedOut = true;
        }
      );
    } catch (error) {
      if (
        timedOut ||
        (error instanceof AwsRequestError &&
          (error.status === 0 ||
            error.status === 408 ||
            error.status === 429 ||
            error.status >= 500 ||
            error.code === 'RequestLimitExceeded' ||
            error.code === 'Throttling'))
      )
        return 'retry-verification';
      throw error;
    }
  }

  /** Recovery without a ready wrapper needs provider or previously captured disk proof. */
  private async stopWithExistingWorkspaceDisk(
    expected: AllocationState,
    workspace: WorkspaceSpecRecord
  ): Promise<boolean | 'retry-verification'> {
    const ref = expected.providerRef;
    const disk = readWorkspaceSnapshotAllocation(this.db);
    if (
      ref === null ||
      disk?.allocationId !== expected.allocationId ||
      disk.owner.workspaceId !== workspace.workspaceId ||
      disk.owner.directory !== workspace.spec.directory
    )
      return false;
    const retained = this.provider.retainedWorkspace !== undefined;
    if (retained) {
      const verified = await this.verifyRetainedWorkspaceDisk(ref);
      if (verified !== true) return verified;
    }

    return this.enqueue(async () => {
      const state = await this.readAllocation();
      const current = this.workspaceSpec();
      const latest = readWorkspaceSnapshotAllocation(this.db);
      if (
        state.kind !== expected.kind ||
        state.allocationId !== expected.allocationId ||
        state.providerRef !== ref ||
        state.connectionId !== expected.connectionId ||
        state.lastActivityAt !== expected.lastActivityAt ||
        (expected.kind === 'disconnected' && state.lastFrameAt !== expected.lastFrameAt) ||
        current?.workspaceId !== workspace.workspaceId ||
        current.desiredState !== workspace.desiredState ||
        current.allocationGeneration !== workspace.allocationGeneration ||
        latest?.invalidationGeneration !== disk.invalidationGeneration ||
        latest.allocationId !== disk.allocationId
      )
        return false;

      if (!retained) {
        const snapshot = readWorkspaceSnapshot(this.db, workspace.workspaceId);
        if (
          latest.captureId === undefined ||
          snapshot?.captureId !== latest.captureId ||
          snapshot.sourceAllocationId !== state.allocationId ||
          snapshot.provider !== this.provider.workspaceSnapshots?.provider ||
          snapshot.runtimeIdentity !== latest.runtimeIdentity ||
          snapshot.capturedAt <= latest.lastMutationAt ||
          snapshot.capturedAt < Date.now() - WORKSPACE_SNAPSHOT_TTL_MS ||
          !sameWorkspaceSnapshotIdentity(snapshot, latest.owner)
        )
          return false;
      }
      await this.commitWorkspaceStop(
        retained ? { providerRef: ref, allocationId: disk.allocationId } : undefined
      );
      return true;
    });
  }

  private startWorkspaceStop(
    idle: boolean,
    expiredReconnect?: AllocationState,
    leaseStopAllocationId?: string
  ): Promise<boolean> {
    if (this.workspaceStopFlight !== null) return this.workspaceStopFlight;
    const flight = this.captureAndStopWorkspace(idle, expiredReconnect, leaseStopAllocationId)
      .catch(error => {
        logControlDiagnostic(
          'sandbox_v1_stop_capture_failed',
          {
            sandboxId: this.sandboxId,
            error: error instanceof Error ? error.name : 'unknown',
          },
          'warn'
        );
        return false;
      })
      .then(async stopped => {
        await this.enqueue(async () => {
          const state = await this.readAllocation();
          if (
            stopped !== true &&
            expiredReconnect !== undefined &&
            this.sameDisconnectedWorkspace(state, expiredReconnect) &&
            this.workspaceMutable() &&
            state.lastFrameAt !== null
          ) {
            const retries = this.workspaceReconnectRetry(state)?.retries ?? 0;
            const pause = this.sandboxTimers().providerStopLadderMs[retries];
            if (stopped === 'retry-verification' && pause !== undefined) {
              this.ctx.storage.kv.put<WorkspaceReconnectRetry>(WORKSPACE_RECONNECT_RETRY_KEY, {
                allocationId: state.allocationId,
                providerRef: state.providerRef,
                connectionId: state.connectionId,
                lastFrameAt: state.lastFrameAt,
                retries: retries + 1,
                nextAt: Date.now() + pause,
              });
            } else {
              // Consume this reconnect deadline. An authenticated hello starts a new window.
              this.ctx.storage.kv.delete(WORKSPACE_RECONNECT_RETRY_KEY);
              await this.writeAllocation({ ...state, lastFrameAt: null }, state);
              logControlDiagnostic(
                'sandbox_v1_reconnect_disk_unverified',
                {
                  sandboxId: this.sandboxId,
                  allocationId: state.allocationId,
                },
                'warn'
              );
            }
          }
          this.workspaceStopFlight = null;
          await this.armAlarm(await this.readAllocation());
        });
        return stopped === true;
      });
    this.workspaceStopFlight = flight;
    return flight;
  }

  private workspaceIdleDue(state: AllocationState, at: number): boolean {
    return (
      state.kind === 'connected' &&
      state.lastActivityAt !== null &&
      at >= state.lastActivityAt + this.sandboxIdleTimeoutMs(state) &&
      liveSandboxProcesses(this.db).length === 0
    );
  }

  private async waitForWrapperSocket(deadlineAt: number): Promise<WebSocket | null> {
    for (;;) {
      const socket = await this.boundSandboxSocket();
      if (socket !== null) return socket;
      if (Date.now() >= deadlineAt) return null;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  /** Starts one durable process; nothing streams until the caller credits it. */
  async startWorkspaceProcess(input: {
    processId: string;
    argv: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs: number;
    detached?: true;
    idempotencyKey?: string;
    requestSha256?: string;
  }): Promise<
    | { ok: true; processId: string; replayed: boolean }
    | { ok: false; error: ControlPlaneRequestError }
  > {
    await this.initialized;
    const workspace = this.workspaceSpec();
    if (!this.workspaceMutable())
      return {
        ok: false,
        error: {
          code: 'workspace_deleted',
          message: 'The workspace is being deleted',
          retryable: false,
        },
      };
    // Validate the cwd before reserving a slot: a refused path must not leave a
    // phantom starting row that counts against the process budget.
    let cwd: string | undefined;
    try {
      cwd = this.workspaceCwd(input.cwd, workspace?.spec.directory ?? '');
    } catch {
      logControlDiagnostic('sandbox_v1_process_refused', {
        sandboxId: this.sandboxId,
        processId: input.processId,
        reason: 'cwd_outside_workspace',
      });
      return {
        ok: false,
        error: {
          code: 'invalid_path',
          message: 'The working directory is not allowed',
          retryable: false,
        },
      };
    }
    const recorded = await this.enqueue(async () => {
      const allocation = await this.readAllocation();
      const start = {
        pid: input.processId,
        argv: input.argv,
        cwd: cwd ?? null,
        allocationGeneration: allocation.allocationId ?? this.sandboxId,
        idempotencyKey: input.idempotencyKey ?? null,
        requestSha256: input.requestSha256 ?? null,
        startedAt: Date.now(),
      };
      const existing = classifySandboxProcessStart(this.db, start);
      if (
        existing === null &&
        liveSandboxProcesses(this.db).length >= SANDBOX_PROCESS_INVENTORY_MAX
      )
        return { kind: 'capacity' as const };
      const current = this.workspaceSpec();
      if (
        existing === null &&
        (current?.desiredState !== 'ready' ||
          current.allocationGeneration !== workspace?.allocationGeneration ||
          this.workspaceStopFlight !== null ||
          allocation.kind !== 'connected')
      )
        return { kind: 'not_ready' as const };
      const result = existing ?? recordSandboxProcessStart(this.db, start);
      logControlDiagnostic('sandbox_v1_process_admitted', {
        sandboxId: this.sandboxId,
        workspaceId: workspace?.workspaceId,
        processId: input.processId,
        result: result.kind,
      });
      return result;
    });
    if (recorded.kind === 'not_ready') {
      return {
        ok: false,
        error: { code: 'not_ready', message: 'The workspace is not available', retryable: true },
      };
    }
    if (recorded.kind === 'capacity') {
      logControlDiagnostic('sandbox_v1_process_capacity_refused', {
        sandboxId: this.sandboxId,
        live: liveSandboxProcesses(this.db).length,
      });
      return {
        ok: false,
        error: {
          code: 'capacity',
          message: `At most ${SANDBOX_PROCESS_INVENTORY_MAX} processes can run at once`,
          retryable: true,
        },
      };
    }
    if (recorded.kind === 'conflict') {
      return {
        ok: false,
        error: {
          code: 'idempotency_conflict',
          message: 'The process ID or idempotency key names another request',
          retryable: false,
        },
      };
    }
    const unconfirmed = {
      code: 'unavailable',
      message: 'The wrapper has not confirmed the process start',
      retryable: true,
    };
    if (recorded.kind === 'replayed') {
      const previous = recorded.record;
      if (previous.status === 'starting' || previous.status === 'lost')
        return { ok: false, error: unconfirmed };
      return { ok: true, processId: previous.pid, replayed: true };
    }
    const grants = this.workspaceNetworkSecretAuthority()?.grants;
    const env =
      grants === undefined ? input.env : { ...input.env, ...networkSecretEnvironment(grants) };
    let wrapperReplied = false;
    const result = await this.requestSandbox(
      {
        type: 'sandbox.process.start',
        requestId: input.processId,
        processId: input.processId,
        argv: input.argv,
        ...(cwd === undefined ? {} : { cwd }),
        ...(env === undefined ? {} : { env }),
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        timeoutMs: input.timeoutMs,
        ...(input.detached === true ? { detached: true } : {}),
      },
      undefined,
      () => {
        wrapperReplied = true;
      }
    );
    if (!result.ok) {
      // A conflict means the wrapper already has this process ID.
      const refused = wrapperReplied && result.error.code !== 'conflict';
      if (refused) {
        await this.enqueue(async () => deleteSandboxProcess(this.db, input.processId));
      } else {
        const status = readSandboxProcess(this.db, input.processId)?.status;
        if (status === 'running' || status === 'exited')
          return { ok: true, processId: input.processId, replayed: false };
      }
      logControlDiagnostic(
        'sandbox_v1_process_start_failed',
        { sandboxId: this.sandboxId, processId: input.processId, code: result.error.code },
        'warn'
      );
      return { ok: false, error: refused ? result.error : unconfirmed };
    }
    await this.enqueue(async () => markSandboxProcessRunning(this.db, input.processId));
    return { ok: true, processId: input.processId, replayed: false };
  }

  async signalWorkspaceProcess(input: {
    processId: string;
    signal: 'TERM' | 'KILL' | 'INT';
  }): Promise<{
    ok: boolean;
    error?: ControlPlaneRequestError;
    deferred?: { operationId: string; generation: string };
  }> {
    await this.initialized;
    const expected = await this.readAllocation();
    return this.enqueue(async () => {
      const state = await this.readAllocation();
      if (
        !this.workspaceMutable() ||
        this.workspaceStopFlight !== null ||
        expected.allocationId !== state.allocationId ||
        expected.connectionId !== state.connectionId
      )
        return {
          ok: false,
          error: {
            code: 'not_ready',
            message: 'The workspace request is no longer current',
            retryable: true,
          },
        };
      const record = readSandboxProcess(this.db, input.processId);
      if (
        record === null ||
        state.allocationId === null ||
        (record.status !== 'starting' && record.status !== 'running') ||
        (record.allocationGeneration !== null && record.allocationGeneration !== state.allocationId)
      )
        return {
          ok: false,
          error: { code: 'not_found', message: 'The process does not exist', retryable: false },
        };

      // The durable request ID lets a successful reply acknowledge this intent after eviction.
      const requestId = crypto.randomUUID();
      recordSandboxProcessSignal(this.db, {
        pid: input.processId,
        signal: input.signal,
        expiresAt: Date.now() + 30_000,
        allocationId: state.allocationId,
        requestId,
      });
      const socket = this.boundWrapperSocket(state);
      const sent =
        socket !== null &&
        this.trySendFrame(socket, {
          type: 'sandbox.process.signal',
          requestId,
          processId: input.processId,
          signal: input.signal,
        });
      logControlDiagnostic('sandbox_v1_process_signalled', {
        sandboxId: this.sandboxId,
        processId: input.processId,
        signal: input.signal,
        delivered: sent,
      });
      await this.armAlarm(state);
      return sent
        ? { ok: true }
        : {
            ok: false,
            deferred: { operationId: requestId, generation: state.allocationId },
          };
    });
  }

  async getWorkspaceProcesses(): Promise<SandboxProcessRecord[]> {
    await this.initialized;
    return listSandboxProcesses(this.db);
  }

  async readWorkspaceProcessOutput(input: {
    processId: string;
    fromSeq: number;
    maxBytes?: number;
  }): Promise<
    | { ok: true; chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> }
    | { ok: false; error: ControlPlaneRequestError }
  > {
    await this.initialized;
    const result = await this.requestSandbox({
      type: 'sandbox.process.output.read',
      requestId: crypto.randomUUID(),
      processId: input.processId,
      fromSeq: input.fromSeq,
      maxBytes: Math.min(Math.max(input.maxBytes ?? 256 * 1024, 1), 1024 * 1024),
    });
    if (!result.ok) return { ok: false, error: result.error };
    const parsed = sandboxProcessOutputChunksSchema.safeParse(result.result);
    return parsed.success
      ? { ok: true, chunks: parsed.data.chunks }
      : {
          ok: false,
          error: { code: 'protocol_error', message: 'Invalid output result', retryable: true },
        };
  }

  /**
   * Runs a bounded command and returns its output. Credit is granted once, so
   * the wrapper sends at most the granted window and the DO never buffers an
   * unbounded stream.
   */
  async execWorkspaceCommand(input: {
    processId: string;
    argv: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
    idempotencyKey?: string;
    requestSha256?: string;
  }): Promise<{
    ok: boolean;
    processId: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    truncated: boolean;
    droppedBytes: number;
    outputGaps: Array<{ fromSeq: number; toSeq: number; reason: 'ring_trim' }>;
    exitError?: string;
    error?: ControlPlaneRequestError;
  }> {
    await this.initialized;
    const creditBytes = 1024 * 1024;
    const collector = {
      stdout: [] as string[],
      stderr: [] as string[],
      bytes: 0,
      truncated: false,
      droppedBytes: 0,
      withheldBytes: 0,
      outputGaps: [] as Array<{ fromSeq: number; toSeq: number; reason: 'ring_trim' }>,
      settle: null as (() => void) | null,
    };
    this.sandboxExecOutput.set(input.processId, collector);
    const started = await this.startWorkspaceProcess({
      processId: input.processId,
      argv: input.argv,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      timeoutMs: input.timeoutMs ?? 5 * 60_000,
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      ...(input.requestSha256 === undefined ? {} : { requestSha256: input.requestSha256 }),
    });
    if (!started.ok) {
      this.sandboxExecOutput.delete(input.processId);
      return {
        ok: false,
        processId: input.processId,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        truncated: false,
        droppedBytes: 0,
        outputGaps: [],
        error: started.error,
      };
    }
    await this.trySendCredit(started.processId, creditBytes);
    const deadline = Date.now() + (input.timeoutMs ?? 5 * 60_000) + 5_000;
    const exit = await new Promise<SandboxProcessRecord['status'] | null>(resolve => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (timer !== null) clearTimeout(timer);
        collector.settle = null;
        resolve(readSandboxProcess(this.db, started.processId)?.status ?? null);
      };
      collector.settle = finish;
      timer = setTimeout(finish, Math.max(1, deadline - Date.now()));
      const record = readSandboxProcess(this.db, started.processId);
      if (record !== null && (record.status === 'exited' || record.status === 'lost')) finish();
    });
    this.sandboxExecOutput.delete(input.processId);
    const record = readSandboxProcess(this.db, started.processId);
    const stdout = collector.stdout.join('');
    const stderr = collector.stderr.join('');
    // Output left in the ring behind an exhausted credit window is incomplete
    // just like a dropped range, so the caller must see `truncated`.
    const incomplete =
      collector.truncated ||
      collector.withheldBytes > 0 ||
      collector.droppedBytes > 0 ||
      record?.error === 'output_drain_timeout' ||
      started.replayed;
    logControlDiagnostic('sandbox_v1_exec_finished', {
      sandboxId: this.sandboxId,
      processId: input.processId,
      status: exit ?? 'unknown',
      exitCode: record?.exitCode ?? null,
      bytes: collector.bytes,
      truncated: incomplete,
      withheldBytes: collector.withheldBytes,
      droppedBytes: collector.droppedBytes,
    });
    if (record === null || record.status !== 'exited') {
      // No terminal frame arrived (disconnect or a lost process): the result is
      // not a success, even if some output was collected.
      logControlDiagnostic('sandbox_v1_exec_missing_terminal', {
        sandboxId: this.sandboxId,
        processId: input.processId,
        status: record?.status ?? 'missing',
      });
      return {
        ok: false,
        processId: input.processId,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout,
        stderr,
        truncated: incomplete,
        droppedBytes: collector.droppedBytes,
        outputGaps: collector.outputGaps,
        error: {
          code: 'terminal_result_missing',
          message: 'The process did not report a terminal result',
          retryable: true,
        },
      };
    }
    return {
      ok: true,
      processId: input.processId,
      exitCode: record.exitCode,
      signal: record.signal,
      timedOut: record.timedOut,
      stdout,
      stderr,
      truncated: incomplete,
      droppedBytes: collector.droppedBytes,
      outputGaps: collector.outputGaps,
      ...(record.error === null ? {} : { exitError: record.error }),
    };
  }

  private async trySendCredit(processId: string, bytes: number): Promise<void> {
    const state = await this.readAllocation();
    const socket = this.boundWrapperSocket(state);
    const record = readSandboxProcess(this.db, processId);
    if (
      socket === null ||
      record === null ||
      !this.workspaceMutable() ||
      (record.allocationGeneration !== null && record.allocationGeneration !== state.allocationId)
    )
      return;
    this.trySendFrame(socket, { type: 'sandbox.process.credit', processId, bytes });
  }

  /** The workspace file API, confined by the wrapper to the workspace root. */
  private async sandboxFiles(): Promise<SandboxFileTransfers | null> {
    const socket = await this.boundSandboxSocket();
    if (socket !== null) this.sandboxWrapperSocket = socket;
    if (this.sandboxFileTransfersInstance !== null) return this.sandboxFileTransfersInstance;
    this.sandboxFileTransfersInstance = new SandboxFileTransfers({
      send: frame => {
        const socket = this.workspaceUploads.get(frame.requestId);
        if (
          socket === undefined ||
          socket !== this.sandboxWrapperSocket ||
          !this.workspaceMutable() ||
          this.workspaceStopFlight !== null
        ) {
          this.workspaceUploads.delete(frame.requestId);
          return false;
        }
        return this.trySendFrame(socket, frame);
      },
      request: (frame, timeoutMs) => this.requestSandbox(frame, timeoutMs),
      finishWrite: requestId => this.workspaceUploads.delete(requestId),
    });
    return this.sandboxFileTransfersInstance;
  }

  private fileRefusal(
    reason:
      | 'sandbox_not_running'
      | 'invalid_path'
      | 'payload_too_large'
      | 'busy'
      | 'workspace_deleted'
  ): { ok: false; error: ControlPlaneRequestError } {
    logControlDiagnostic('sandbox_v1_file_refused', { sandboxId: this.sandboxId, reason });
    const messages = {
      sandbox_not_running: 'The sandbox is not running',
      invalid_path: 'The path is not allowed',
      payload_too_large: 'Files are at most 10 MiB',
      busy: 'Too many file transfers are in progress',
      workspace_deleted: 'The workspace is being deleted',
    } as const;
    return {
      ok: false,
      error: {
        code: reason,
        message: messages[reason],
        retryable: reason === 'sandbox_not_running' || reason === 'busy',
      },
    };
  }

  async readWorkspaceFile(path: string) {
    const files = await this.sandboxFiles();
    if (files === null)
      return {
        ok: false as const,
        error: { code: 'not_ready', message: 'Sandbox not ready', retryable: true },
      };
    return files.readFile(path);
  }

  async writeWorkspaceFile(
    path: string,
    content: Uint8Array,
    mode?: number,
    fileMode?: 'create' | 'append'
  ) {
    if (!this.workspaceMutable()) return this.fileRefusal('workspace_deleted');
    const files = await this.sandboxFiles();
    if (files === null)
      return {
        ok: false as const,
        error: { code: 'not_ready', message: 'Sandbox not ready', retryable: true },
      };
    return files.writeFile(path, content, mode, fileMode);
  }

  async listWorkspaceFiles(path: string, cursor?: string, limit?: number) {
    const files = await this.sandboxFiles();
    if (files === null)
      return {
        ok: false as const,
        error: { code: 'not_ready', message: 'Sandbox not ready', retryable: true },
      };
    return files.list(path, cursor, limit);
  }

  async removeWorkspacePath(path: string) {
    if (!this.workspaceMutable()) return this.fileRefusal('workspace_deleted');
    const files = await this.sandboxFiles();
    if (files === null)
      return {
        ok: false as const,
        error: { code: 'not_ready', message: 'Sandbox not ready', retryable: true },
      };
    return files.remove(path);
  }

  async mkdirWorkspacePath(path: string) {
    if (!this.workspaceMutable()) return this.fileRefusal('workspace_deleted');
    const files = await this.sandboxFiles();
    if (files === null)
      return {
        ok: false as const,
        error: { code: 'not_ready', message: 'Sandbox not ready', retryable: true },
      };
    return files.mkdir(path);
  }

  async renameWorkspacePath(from: string, to: string) {
    if (!this.workspaceMutable()) return this.fileRefusal('workspace_deleted');
    const files = await this.sandboxFiles();
    if (files === null)
      return {
        ok: false as const,
        error: { code: 'not_ready', message: 'Sandbox not ready', retryable: true },
      };
    return files.rename(from, to);
  }

  /** Serves the workspace diff from the wrapper, with no chat route. */
  async getWorkspaceChanges(): Promise<
    | { ok: true; diff: string; files: number; truncated: boolean }
    | { ok: false; error: ControlPlaneRequestError }
  > {
    await this.initialized;
    const workspace = this.workspaceSpec();
    if (
      workspace !== null &&
      workspace.spec.repositories.length === 0 &&
      workspace.spec.mode === 'blank'
    ) {
      logControlDiagnostic('sandbox_v1_changes_refused', {
        sandboxId: this.sandboxId,
        workspaceId: workspace.workspaceId,
        reason: 'sandbox_has_no_repository',
      });
      return {
        ok: false,
        error: {
          code: 'sandbox_has_no_repository',
          message: 'The workspace has no repository',
          retryable: false,
        },
      };
    }
    const result = await this.requestSandbox(
      { type: 'sandbox.changes', requestId: crypto.randomUUID() },
      60_000
    );
    if (!result.ok) return { ok: false, error: result.error };
    const parsed = sandboxChangesResultSchema.safeParse(result.result);
    return parsed.success
      ? { ok: true, ...parsed.data }
      : {
          ok: false,
          error: { code: 'protocol_error', message: 'Invalid changes result', retryable: true },
        };
  }

  /**
   * Stops compute while keeping the workspace record and its disk identity. A
   * durable provider confirms a disk capture before the stop; a capture failure
   * refuses the stop instead of reporting a durable disk that was lost.
   */
  async stopWorkspaceSandbox(): Promise<{
    generation: string;
    stopRequested: boolean;
    error?: ControlPlaneRequestError;
  }> {
    await this.initialized;
    const workspace = this.workspaceSpec();
    if (workspace === null)
      return {
        generation: '',
        stopRequested: false,
        error: { code: 'not_found', message: 'The workspace does not exist', retryable: false },
      };
    if (workspace.desiredState === 'deleted')
      return {
        generation: '',
        stopRequested: false,
        error: { code: 'workspace_deleted', message: 'The workspace is deleted', retryable: false },
      };
    const generation = crypto.randomUUID();
    if (!(await this.startWorkspaceStop(false)))
      return {
        generation,
        stopRequested: false,
        error: {
          code: 'capture_failed',
          message: 'There is no verified recoverable disk for the current allocation',
          retryable: true,
        },
      };
    logControlDiagnostic('sandbox_v1_stop_requested', {
      sandboxId: this.sandboxId,
      workspaceId: workspace.workspaceId,
      generation,
    });
    return { generation, stopRequested: true };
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
   */
  async wakeWorkspaceSandbox(input: {
    ensure?: EnsureAllocationInput;
    credentials?: SandboxPrepareCredentials;
    spec?: SandboxPrepareSpec;
  }): Promise<{ generation: string; preparing: boolean; error?: ControlPlaneRequestError }> {
    await this.initialized;
    const workspace = this.requireLiveWorkspace();
    const allocation = await this.readAllocation();
    if (
      this.workspaceComputeIsDurable() &&
      (allocation.kind === 'disconnected' ||
        allocation.kind === 'stopping' ||
        allocation.unconfirmedProviderRef !== null)
    )
      return this.diskRecoveryPending();
    // A started release owns the disk. Do not ask the provider before the gate:
    // that lookup can advance the teardown outside the alarm's retry backoff.
    if (this.retainedWorkspaceRelease()?.startedAt !== undefined) return this.diskRecoveryPending();
    const parsed =
      input.spec ??
      (workspace.prepareSpecJson === null
        ? null
        : parsePersistedPrepareSpec(workspace.prepareSpecJson));
    if (parsed === null) {
      return {
        generation: '',
        preparing: false,
        error: {
          code: 'not_ready',
          message: 'The workspace needs a valid preparation before wake',
          retryable: true,
        },
      };
    }
    // The disk source changes this wake only when its answer can change the
    // outcome: a layered workspace that did not rebuild its preparation, or a
    // wake without the Git credentials a fresh clone needs. A plain sandbox with
    // sufficient credentials takes the base path, and its background launch
    // keeps the provider's own disk check and retry.
    const allocationStopped = (await this.readAllocation()).kind === 'stopped';
    const needsRebuiltLayers = hasWorkspaceLayers(workspace.spec) && input.spec === undefined;
    const cloneCredentialsAvailable = workspaceCloneCredentialsAvailable(parsed, input.credentials);
    let prepareFreshDisk = false;
    if (allocationStopped && (needsRebuiltLayers || !cloneCredentialsAvailable)) {
      try {
        prepareFreshDisk = !(await this.workspaceDiskCanRestore(workspace));
      } catch (error) {
        // An inconclusive provider disk check is a retryable disk state, not a
        // wake failure: do not rebuild the layers and do not start compute.
        if (error instanceof ProviderCreationError && error.code === 'stopping')
          return this.diskRecoveryPending();
        throw error;
      }
    }
    // A persisted preparation omits the environment and profile layers (their
    // variables, decrypted secrets and every root's credential). A fresh disk
    // cannot restore them, so a layered workspace refuses a caller that did not
    // rebuild the preparation. This is the disk decision, not a credential
    // check: a blank workspace needs no Git credential and would otherwise
    // start commands without its profile values.
    if (prepareFreshDisk && needsRebuiltLayers) {
      logControlDiagnostic('sandbox_v1_layers_required', {
        sandboxId: this.sandboxId,
        workspaceId: workspace.workspaceId,
        reason: 'fresh_disk_requires_rebuilt_preparation',
      });
      return {
        generation: '',
        preparing: false,
        error: {
          code: 'layers_required',
          message: 'The workspace needs its environment and profile layers to prepare a fresh disk',
          retryable: true,
        },
      };
    }
    if (prepareFreshDisk && !cloneCredentialsAvailable) {
      logControlDiagnostic('workspace_credential_expired', {
        sandboxId: this.sandboxId,
        workspaceId: workspace.workspaceId,
        reason: 'wake_requires_credentials',
      });
      return {
        generation: '',
        preparing: false,
        error: {
          code: 'credential_expired',
          message: 'The workspace needs a fresh Git credential to start',
          retryable: true,
        },
      };
    }
    try {
      const result = await this.prepareWorkspaceSandbox({ ...input, spec: parsed });
      return { generation: result.generation, preparing: true };
    } catch (error) {
      if (!(error instanceof V1Failure)) throw error;
      return {
        generation: '',
        preparing: false,
        error: {
          code: error.code,
          message: error.message,
          retryable: error.options.retryable ?? false,
        },
      };
    }
  }

  /**
   * The retryable refusal while the allocation's disk cannot be confirmed as
   * recovered. A durable allocation that is still stopping and a provider whose
   * retained-disk check answers `stopping` get the same answer.
   */
  private diskRecoveryPending(): {
    generation: string;
    preparing: false;
    error: ControlPlaneRequestError;
  } {
    return {
      generation: '',
      preparing: false,
      error: {
        code: 'disk_recovery_pending',
        message: 'The current workspace disk needs a confirmed stop or wrapper reconnect',
        retryable: true,
      },
    };
  }

  /** The retryable V1 refusal while a release owns the workspace disk. */
  private diskRecoveryPendingFailure(): V1Failure {
    return new V1Failure(
      503,
      'disk_recovery_pending',
      'The current workspace disk is being released',
      { retryable: true }
    );
  }

  async prepareV1WorkspaceSandbox(input: {
    spec: SandboxPrepareSpec;
    credentials?: SandboxPrepareCredentials;
  }): Promise<{ error?: ControlPlaneRequestError }> {
    try {
      await this.prepareWorkspaceSandbox(input);
      return {};
    } catch (error) {
      if (!(error instanceof V1Failure)) throw error;
      return {
        error: {
          code: error.code,
          message: error.message,
          retryable: error.options.retryable ?? false,
        },
      };
    }
  }

  private async workspaceDiskCanRestore(workspace: WorkspaceSpecRecord): Promise<boolean> {
    // A started release owns the disk. Do not ask the provider: its answer can
    // advance the teardown outside the alarm's retry backoff. The retryable
    // pending state is not "no disk": callers translate `stopping`.
    if (this.retainedWorkspaceRelease()?.startedAt !== undefined)
      throw new ProviderCreationError('stopping');
    const stop = this.requiresSandboxV1() ? await this.readWorkspaceStop() : undefined;
    const snapshot = readWorkspaceSnapshot(this.db, workspace.workspaceId);
    if (
      stop?.retainedDisk === undefined &&
      snapshot !== null &&
      snapshot.provider === this.provider.workspaceSnapshots?.provider &&
      snapshot.directory === workspace.spec.directory &&
      snapshot.sandboxId === this.sandboxId
    )
      return true;
    const disk = readWorkspaceSnapshotAllocation(this.db);
    return (
      disk?.owner.workspaceId === workspace.workspaceId &&
      disk.owner.directory === workspace.spec.directory &&
      retainedWorkspaceRestore(disk, disk.owner, stop?.retainedDisk?.allocationId) !== undefined &&
      (await this.provider.retainedWorkspace?.available(stop?.retainedDisk?.providerRef)) === true
    );
  }

  /**
   * Deletes the workspace through the durable deletion journal. The caller
   * proves ownership before this RPC; the DO proves the stored workspace
   * binding before any snapshot, secret or compute cleanup, fences later wake
   * and prepare, and reports whether the runtime cleanup already completed.
   */
  async deleteWorkspaceSandbox(input: {
    workspaceId: string;
    kiloUserId: string;
  }): Promise<{ deleted: true; cleanup: 'complete' | 'pending' }> {
    await this.initialized;
    const workspace = this.workspaceSpec();
    if (workspace === null) throw new Error('The sandbox has no workspace record');
    if (workspace.workspaceId !== input.workspaceId)
      throw new Error('The stored workspace does not match the deleted workspace');
    // Authorize before any tombstone or grant change: a wrong owner must not
    // disable the workspace on its way to a rejected request.
    await this.initializeOwner(input.kiloUserId);
    await this.enqueue(async () => {
      if (this.workspaceSpec()?.desiredState === 'deleted') return;
      // The tombstone is also the durable cleanup intent. Arm recovery before
      // publishing it so interruption before the provider journal is retryable.
      const retryAt = await this.armWorkspaceDeletionRecovery();
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.kv.put(WORKSPACE_DELETION_RETRY_AT_KEY, retryAt);
        markWorkspaceDeleted(this.db);
        abandonSandboxProcesses(this.db);
        revokeWorkspacePrepareGrant(this.db);
        deleteWorkspaceNetworkSecretGrants(this.db, workspace.workspaceId);
      });
      // The deletion owns the disk now, so a scheduled release stops tracking it.
      await this.cancelRetainedWorkspaceRelease('workspace_deleted');
      this.fenceWorkspaceSnapshot('workspace_deleted');
      logControlDiagnostic('sandbox_v1_workspace_delete_started', {
        sandboxId: this.sandboxId,
        workspaceId: workspace.workspaceId,
      });
    });
    return { deleted: true, cleanup: await this.finishWorkspaceDeletion(workspace) };
  }

  private async armWorkspaceDeletionRecovery(): Promise<number> {
    const alarm = await this.ctx.storage.getAlarm();
    const retryAt = Date.now() + ALARM_FAILURE_BACKOFF_MS;
    const previous = this.ctx.storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
    saveMaintenanceAlarmAt(
      this.ctx.storage,
      firstAlarmAt(previous === undefined ? alarm : previous, retryAt)
    );
    if (alarm === null || alarm > retryAt) await this.ctx.storage.setAlarm(retryAt);
    return retryAt;
  }

  private async workspaceDeletionPending(workspace: WorkspaceSpecRecord | null): Promise<boolean> {
    if (workspace?.desiredState !== 'deleted') return false;
    const journal = await loadWorktreeDeletionJournal(this.ctx.storage, workspace.workspaceId);
    return journal?.resourcesCleaned !== true || !journal.destroyed;
  }

  private finishWorkspaceDeletion(workspace: WorkspaceSpecRecord): Promise<'complete' | 'pending'> {
    if (this.workspaceDeletionFlight !== null) return this.workspaceDeletionFlight;
    const flight = this.deleteWorktreeResources({
      worktreeId: workspace.workspaceId as ControlPlaneWorktreeDeletionInput['worktreeId'],
      kiloUserId: workspace.spec.owner.userId,
      ...(workspace.spec.owner.orgId === null
        ? {}
        : { organizationId: workspace.spec.owner.orgId }),
      location: { sandboxId: this.sandboxId, provider: this.providerForLocation() },
      sessionIds: [],
    })
      .then(
        () => {
          this.ctx.storage.kv.delete(WORKSPACE_DELETION_RETRY_AT_KEY);
          return 'complete' as const;
        },
        error => {
          logControlDiagnostic(
            'sandbox_v1_workspace_delete_pending',
            {
              sandboxId: this.sandboxId,
              workspaceId: workspace.workspaceId,
              reason: error instanceof Error ? error.name : 'unknown',
            },
            'warn'
          );
          return 'pending' as const;
        }
      )
      .finally(async () => {
        this.workspaceDeletionFlight = null;
        await this.enqueue(async () => this.armAlarm(await this.readAllocation()));
      });
    this.workspaceDeletionFlight = flight;
    return flight;
  }

  async getV1WorkspaceSummary() {
    const snapshot = await this.getStatusSnapshot(null);
    return { workspace: this.workspaceSpec(), status: snapshot.status };
  }

  async patchV1WorkspaceSpec(label: string | null): Promise<boolean> {
    await this.initialized;
    return this.enqueue(async () => this.workspaceMutable() && patchWorkspaceLabel(this.db, label));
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
      workspace: this.workspaceSpec(),
      persistence: this.workspaceComputeIsDurable() ? 'durable' : 'ephemeral',
      processes: listSandboxProcesses(this.db),
    };
  }

  /** True when this sandbox must refuse a wrapper without the sandbox-v1 runtime. */
  private requiresSandboxV1(): boolean {
    const workspace = this.workspaceSpec();
    return workspace !== null && isSandboxV1Workspace(workspace);
  }

  /**
   * The authoritative compute-admission recheck inside the DO. It reads the persisted placement
   * and payer and re-proves the rollout, the live account and the entitlement immediately before
   * physical compute is created, resumed or its grants renewed, so a queued send, an alarm flush
   * or a paid-to-free downgrade cannot start compute the API would refuse.
   */
  private async v1ComputeAdmission() {
    const workspace = this.workspaceSpec();
    if (workspace === null || !isSandboxV1Workspace(workspace)) return { ok: true } as const;
    const { admitWorkspaceCompute } = await import('../../v1/admission.js');
    const result = await admitWorkspaceCompute({
      env: this.env,
      owner: { userId: workspace.spec.owner.userId, orgId: workspace.spec.owner.orgId },
      providerBinding: workspace.spec.providerBinding,
      allocation: workspace.spec.allocation,
    });
    if (!result.ok) {
      logControlDiagnostic(
        'sandbox_v1_compute_refused',
        { sandboxId: this.sandboxId, reason: result.reason },
        'warn'
      );
    }
    return result;
  }

  private async v1ComputeAdmitted(): Promise<boolean> {
    return (await this.v1ComputeAdmission()).ok;
  }

  private workspaceAdmissionCheckAt(): number {
    const scheduled = this.ctx.storage.kv.get<number>(COMPUTE_ADMISSION_CHECK_KEY);
    if (scheduled !== undefined) return scheduled;
    const next = Date.now() + COMPUTE_ADMISSION_INTERVAL_MS;
    this.ctx.storage.kv.put(COMPUTE_ADMISSION_CHECK_KEY, next);
    return next;
  }

  private recheckWorkspaceLease(state: AllocationState, renew = false): Promise<void> {
    if (
      state.allocationId === null ||
      state.providerRef === null ||
      this.workspaceStopFlight !== null
    )
      return Promise.resolve();
    const { allocationId, providerRef } = state;
    const inFlight = this.workspaceLeaseFlight;
    if (inFlight?.allocationId === allocationId) {
      inFlight.renew ||= renew;
      return inFlight.promise;
    }
    const flight = {
      allocationId,
      renew,
      promise: Promise.resolve().then(async () => {
        try {
          await this.checkWorkspaceLease(flight, providerRef);
        } catch (error) {
          logControlDiagnostic(
            'lease_renewal_failed',
            {
              allocationId,
              reason: 'admission_check_failed',
              errorName: error instanceof Error ? error.name : 'unknown',
            },
            'warn'
          );
        } finally {
          if (this.workspaceLeaseFlight === flight) this.workspaceLeaseFlight = null;
        }
      }),
    };
    this.workspaceLeaseFlight = flight;
    return flight.promise;
  }

  private async checkWorkspaceLease(
    request: { allocationId: string; renew: boolean },
    providerRef: string
  ): Promise<void> {
    const { allocationId } = request;
    const startedAt = Date.now();
    const persisted = this.ctx.storage.kv.get<WorkspaceProviderLease>(WORKSPACE_PROVIDER_LEASE_KEY);
    const lease = persisted?.allocationId === allocationId ? persisted : { allocationId };
    // Keep time for the normal disk capture and stop after the last confirmed lease.
    const stopBy =
      lease.expiresAt === undefined ? Infinity : lease.expiresAt - DEADLINE_MS.idleStopLeaseMargin;
    const admission = await withTimeout(
      this.v1ComputeAdmission(),
      COMPUTE_ADMISSION_TIMEOUT_MS,
      'Compute admission timed out'
    ).catch(() => {
      logControlDiagnostic(
        'sandbox_v1_compute_refused',
        { reason: 'entitlement_check_unavailable' },
        'warn'
      );
      return { ok: false, retryable: true } as const;
    });
    let expiresAt = lease.expiresAt;
    let unavailable = !admission.ok && admission.retryable === true;
    const current = await this.readAllocation();
    if (
      current.kind !== 'connected' ||
      current.allocationId !== allocationId ||
      current.providerRef !== providerRef ||
      this.workspaceStopFlight !== null
    )
      return;
    if (
      admission.ok &&
      (request.renew ||
        expiresAt === undefined ||
        lease.retryUntil !== undefined ||
        stopBy <= startedAt + COMPUTE_ADMISSION_INTERVAL_MS)
    ) {
      const leaseMs = this.workspaceLeaseMs();
      const renewalStartedAt = Date.now();
      const renewed = await withTimeout(
        this.provider.ensureLeaseAtLeast(providerRef, leaseMs),
        COMPUTE_ADMISSION_TIMEOUT_MS,
        'Sandbox lease renewal timed out'
      ).then(
        () => true,
        () => false
      );
      if (renewed) {
        expiresAt = Math.max(expiresAt ?? 0, renewalStartedAt + leaseMs);
      } else {
        unavailable = true;
        logControlDiagnostic(
          'lease_renewal_failed',
          { allocationId, reason: 'provider_unavailable' },
          'warn'
        );
      }
    }
    await this.enqueue(async () => {
      const latest = await this.readAllocation();
      if (
        latest.kind !== 'connected' ||
        latest.allocationId !== allocationId ||
        latest.providerRef !== providerRef ||
        !this.workspaceMutable()
      )
        return;
      const now = Date.now();
      const retryUntil = unavailable
        ? (lease.retryUntil ?? Math.min(startedAt + COMPUTE_ADMISSION_RETRY_WINDOW_MS, stopBy))
        : undefined;
      this.ctx.storage.kv.put<WorkspaceProviderLease>(WORKSPACE_PROVIDER_LEASE_KEY, {
        allocationId,
        expiresAt,
        retryUntil,
      });
      const stop =
        (!admission.ok && !admission.retryable) || (retryUntil !== undefined && now >= retryUntil);
      const checkAt = stop
        ? now + COMPUTE_ADMISSION_RETRY_MS
        : retryUntil === undefined
          ? Math.min(
              now + COMPUTE_ADMISSION_INTERVAL_MS,
              (expiresAt ?? Infinity) - DEADLINE_MS.idleStopLeaseMargin
            )
          : Math.min(now + COMPUTE_ADMISSION_RETRY_MS, retryUntil);
      this.ctx.storage.kv.put(COMPUTE_ADMISSION_CHECK_KEY, checkAt);
      if (stop) {
        logControlDiagnostic('sandbox_v1_compute_stop_requested', {
          allocationId,
          reason: retryUntil === undefined ? 'entitlement_denied' : 'lease_retry_exhausted',
        });
        this.ctx.waitUntil(this.startWorkspaceStop(false, undefined, allocationId));
      }
      await this.armAlarm(latest);
    });
  }

  private async assertV1ComputeAdmission(): Promise<void> {
    const admission = await this.v1ComputeAdmission();
    if (admission.ok) return;
    if (admission.retryable)
      throw new V1Failure(
        503,
        'compute_admission_unavailable',
        'Compute admission is unavailable',
        { retryable: true }
      );
    throw new V1Failure(
      403,
      'compute_not_entitled',
      'The workspace is not entitled to sandbox compute'
    );
  }

  /**
   * Frames that carry bulk data bypass the serial lifecycle queue: a busy
   * stdout or file transfer must never delay a heartbeat, a grant renewal or a
   * prepare. They only append to bounded buffers and are safe out of order.
   */
  private handleSandboxDataFrame(message: string | ArrayBuffer): boolean {
    let parsed: unknown;
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      parsed = JSON.parse(text);
    } catch {
      return false;
    }
    if (!isRecord(parsed)) return false;
    const type = parsed.type;
    if (type !== 'sandbox.process.output' && type !== 'sandbox.file.data') return false;
    const frame = controlPlaneWrapperFrameSchema.safeParse(parsed);
    if (!frame.success) return false;
    const data = frame.data;
    if (data.type === 'sandbox.file.data') {
      this.sandboxFileTransfersInstance?.acceptData(data);
      return true;
    }
    if (data.type === 'sandbox.process.output') {
      recordSandboxProcessOutput(this.db, { pid: data.processId, seq: data.seq });
      const collector = this.sandboxExecOutput.get(data.processId);
      if (collector !== null && collector !== undefined) {
        const bytes = Buffer.from(data.data, 'base64').byteLength;
        if (collector.bytes + bytes <= 1024 * 1024) {
          collector.bytes += bytes;
          if (data.stream === 'stdout')
            collector.stdout.push(Buffer.from(data.data, 'base64').toString('utf8'));
          else collector.stderr.push(Buffer.from(data.data, 'base64').toString('utf8'));
          // Return the credit so the wrapper keeps streaming inside the window.
          const socket = this.sandboxWrapperSocket;
          if (socket !== null && socket.readyState === WebSocket.OPEN) {
            this.trySendFrame(socket, {
              type: 'sandbox.process.credit',
              processId: data.processId,
              bytes,
            });
          }
        } else {
          collector.truncated = true;
        }
      }
      return true;
    }
    return false;
  }

  /**
   * Derived from the routes table on every lookup, so no route write can leave
   * it stale. SQLite extracts only the origin; an unreadable credential source
   * keeps the longer interactive window.
   */
  private sandboxIdleTimeoutMs(state: AllocationState | null): number {
    const timers = this.sandboxTimers();
    // The workspace's own timeout wins over every origin-derived default, down
    // to the stopped state: a caller that asked for 30 minutes keeps it.
    const configured = workspaceIdleTimeoutMs(this.workspaceSpec());
    if (state?.kind !== 'connected') return configured ?? timers.idleMs;
    const source = routesTable.credential_source;
    const routes = this.db
      .select({
        state: routesTable.state,
        readable: sql<number>`coalesce(json_valid(${source}), 1)`,
        origin: sql<unknown>`case when json_valid(${source}) then json_extract(${source}, '$.createdOnPlatform') end`,
      })
      .from(routesTable)
      .all();
    const normal =
      configured ??
      (routes.some(route => route.state === 'preparing' || route.readable === 0) ||
      sandboxIdlePolicyForOrigins(routes.map(route => route.origin)) === 'interactive'
        ? timers.idleMs
        : timers.unattendedIdleMs);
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
