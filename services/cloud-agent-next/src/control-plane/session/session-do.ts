import {
  CONTROL_PLANE_STORAGE_GENERATION,
  CONTROL_PLANE_STORAGE_GENERATION_KEY,
  storageRequiresGenerationWipe,
} from '../storage-generation.js';
import {
  factoryOperationReceipt,
  factoryOperationSchema,
  factoryQuestionReceipt,
  factoryQuestionReplySchema,
  factoryQuestions,
  storeFactoryOperation,
  storeFactoryQuestion,
} from './factory-operations.js';
import {
  createRuntimeDelegation,
  delegationMatchesMetadata,
  renewRuntimeDelegation,
  revokeRuntimeDelegation,
  RUNTIME_DELEGATION_KEY,
  runtimeDelegationCall,
  runtimeDelegationCustodySchema,
  runtimeDelegationDeadlineSeconds,
  runtimeDelegationIdentity,
  runtimeDelegationReservationSchema,
  runtimeDelegationSignal,
  type RuntimeDelegationCustody,
} from '../../uts/runtime-delegation.js';
import { environmentReferenceSchema } from '../../environment-build/reference.js';
import {
  workspaceSnapshotIdentity,
  type WorkspaceSnapshotIdentity,
} from '../sandbox/workspace-snapshot.js';
import { readCustomerBillingFailure } from '../../persistence/customer-billing-failure.js';
import { sameHostedGitHubRepositories } from '../../persistence/hosted-github-repositories.js';
import { DurableObject } from 'cloudflare:workers';
import {
  factoryStopFenceSchema,
  type FactoryStopFence,
  type FactoryStopResult,
} from '../factory-stop.js';
import { markRetryable } from '../../utils/retryable-registry.js';
import {
  cloudWakeupCommandSchema,
  cloudWakeupInstruction,
  type CloudWakeup,
  type CloudWakeupCommand,
  type CloudWakeupReply,
} from '../../shared/cloud-wakeup.js';
import { createCloudWakeups } from './wakeups.js';
import {
  checkFactoryGrant,
  FactoryGrantUnavailableError,
  matchesFactoryGrant,
  validFactoryRuntimeTokens,
} from './factory-grant.js';
import {
  ALARM_FAILURE_BACKOFF_MS,
  SESSION_ALARM_OBLIGATIONS,
  nextAlarmAfterFailure,
  pruneExpiredBackoff,
  type AlarmCandidate,
  type SessionAlarmObligation,
} from '../alarm-failure-backoff.js';
import {
  firstAlarmAt,
  MAINTENANCE_ALARM_AT_KEY,
  runSocketOnlyAlarm,
  saveMaintenanceAlarmAt,
} from '../socket-alarm.js';
import { isCloudWakeupEnabledForOrg } from '../../cloud-wakeup-rollout.js';
import {
  isStalePastAlarm,
  shouldReplaceAlarm,
  stubRetryForDeadline,
  withCallScope,
  withTimeout,
} from '@kilocode/worker-utils';
import { logRuntimeProxyReceipt } from '../../runtime-credential-proxy-receipt.js';
import { normalizeGitUrl } from '@kilocode/worker-utils';
import {
  renewRuntimeAuthorization,
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
  unsealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import type {
  RuntimeAuthorization,
  RuntimeTokenDestination,
  RuntimeTokens,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  RuntimeAuthorizationSchema,
  RuntimeTokenDestinationSchema,
  RuntimeTokensSchema,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  isWorkspaceAnchorMetadata,
  workspaceSessionIdForMetadata,
  type WorkspaceAuthoritySeed,
} from '../../cloud-agent-authority.js';
import { acceptSidebarParent, replaySidebarParent } from '../../workspace-uts-grants.js';
import { WorkspaceParentBindingSchema } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { getWorkspaceStub } from '../workspace/workspace-stub.js';
import { sessionCallbackContext } from './callback-context.js';
import {
  createSessionChainTiming,
  SESSION_CHAIN_EMIT_FAILED_MESSAGE,
  SESSION_CHAIN_SLOW_MESSAGE,
  type SessionChainTiming,
  type SessionChainTimingReport,
} from './chain-timing.js';
import {
  createSessionListStatusOutbox,
  deriveSessionListStatus,
  nativeSessionTitle,
  TRANSCRIPT_EVENT_TYPES,
} from './list-status.js';
import { createNativeLiveSummary, type NativeLiveSummary } from './native-live-summary.js';
import { createSessionLiveStatePublisher, isBackgroundActivityEvent } from './live-state.js';
import { hasBrowserTerminalSocket } from '../../sandbox-session/terminal-bridge.js';
import { createRuntimeHarnessRecorder } from './runtime-harness-record.js';
import { readConversationSource } from './conversation-history.js';
import {
  cloudAgentWorktreeIdSchema,
  cloudAgentWorktreeLocationSchema,
  createSessionForCloudAgentSchema,
  type CreateSessionForCloudAgentParams,
  type CloudAgentChildSessionLineage,
  type CloudAgentWorktreeLocation,
  type PublishCloudAgentSessionStatusParams,
} from '@kilocode/session-ingest-contracts';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { asc, eq } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import { type CustomerBillingFailure } from '@kilocode/session-ingest-contracts';
import { SESSION_AUTHORIZATION_UNAVAILABLE_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import {
  readCloudAgentNextSecret,
  secretReadFailure,
  type SecretReadFailure,
} from '../../secrets.js';
import { sessionIngest, sessionIngestAuth } from '../../session-ingest-auth.js';
import type { CallbackTarget } from '../../callbacks/index.js';
import {
  CALLBACK_PROVENANCE_QUEUE,
  type CallbackQueueTraceContext,
} from '../../callbacks/types.js';
import { parseCallbackTraceContext, storeMessageCallbackTrace } from './message-callback-trace.js';
import { doCapabilityArgs, signQueueMessage } from '../../do-capability.js';
import { webhookCallbackSenderAuth } from '../../callbacks/callback-auth.js';
import type { DurableAdmissionAck } from '../../execution/types.js';
import { getSandboxProviderBinding } from '../../persistence/session-metadata.js';
import { withStackedWorkspaceInstruction } from '../../session/stacked-workspace-instruction.js';
import { sameSandboxProviderBinding } from '../../sandbox-provider-binding.js';
import { logger } from '../../logger.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import {
  advanceHostedLease,
  hostedLeaseTransitionId,
  HOSTED_STORAGE_LIMIT_CODE,
  precreateHostedSession,
  updateHostedSessionMetadata,
} from '../../session-sync-hosted-lifecycle.js';
import {
  clearHostedRefusal,
  createHostedLeaseCoordinator,
  HOSTED_LEASE_BIND_MS,
  HostedLeaseUnavailableError,
  readHostedRefusal,
  recordHostedRefusal,
  SESSION_SYNC_LEASE_KEY,
  uploadLeaseAction,
  uploadLeaseFromBind,
  uploadLeaseOwner,
  type HostedLeaseAdvanceOutcome,
  type HostedLeaseDecision,
  type HostedLeaseRead,
  type SessionSyncLeaseBindResult,
} from '../../session-sync-hosted-lease.js';
import type { HostedProducer } from '@kilocode/worker-utils/cloud-agent-session-sync';
import {
  botGrantDenied,
  registerDiscordRunStream,
  sameBotGrant,
  type BotGrantBinding,
  type BotReservation,
} from '../../bot-work-grant.js';
import {
  BOT_LAUNCH_CONSUMED_KEY,
  createBotSessionRuntime,
} from '../../session/bot-session-runtime.js';
import type { WrapperPty } from '../../terminal/types.js';
import type { OperationResult } from '../../persistence/types.js';
import {
  CurrentSessionMetadataSchema,
  parseSessionMetadata,
  serializeSessionMetadata,
  retiredRuntimeMessage,
  type SessionMetadata,
} from '../../persistence/session-metadata.js';
import {
  confirmRuntimeProxyAuthorizationDenial,
  issuePersistedRuntimeProxyGrant,
  resolvePersistedRuntimeProxyCredential,
  runtimeProxyAuthorizationDenial,
  type RuntimeProxyAuthorizationDenial,
  type RuntimeProxyBacking,
  type RuntimeProxyCredential,
  type RuntimeProxyGrantIssuance,
  type RuntimeProxyIssuance,
  type RuntimeProxyGrantResolution,
} from '../../runtime-credential-proxy-rpc.js';
import {
  backingTokenGrantScope,
  invalidateUtsRuntimeHandleVerificationCache,
  matchesRuntimeProxyGrantHandle,
  resolveRuntimeHandleIssuer,
  RUNTIME_PROXY_GRANT_KEY,
  runtimeHandleVerificationMethod,
  runtimeProxyClaimsMatchFence,
  runtimeProxyGrantSchema,
  sameRuntimeProxyGrantFence,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleWithSecret,
  type RuntimeProxyHandleClaims,
} from '../../runtime-credential-proxy.js';
import {
  admitSandboxGrant,
  mintSandboxGrantToken,
  sandboxStateAfterStop,
  sandboxStateForAttempt,
  retireSandboxGrants,
  sandboxGrantRetryAt,
  sandboxGrantScope,
  sandboxGrantSelected,
} from '../../uts-sandbox-grant.js';
import { classifyRuntimeProxyFenceError, readRuntimeProxyFence } from './runtime-proxy-fence.js';
import {
  SCOPE_BACKING_DENIED,
  type ScopeBackingAnswer,
  type ScopeHandleResolution,
} from '../sandbox/accepted-handles.js';
import type { AllocationView } from '../sandbox/allocation.js';
import {
  getRuntimeAuthorizationRecoveryState as readRuntimeAuthorizationRecoveryState,
  issuedRuntimeTokenAuth,
  RUNTIME_AUTHORIZATION_KEY,
  renewStoredRuntimeAuthorization,
} from '../../session/runtime-authorization-persistence.js';
import {
  clearSessionIngestRuntimeState,
  type HeldRuntimeTokenContainer,
  SessionIngestRuntimeDeniedError,
  sessionIngestRuntimeToken,
} from '../../session-ingest-runtime-token.js';
import { sessionRuntimeLocator } from '../../sandbox-control/worktree-ownership.js';
import { logRuntimeAuthorizationDiagnostic } from '../../session/runtime-authorization-diagnostics.js';
import { applyControlPlanePreparingEvent } from '../../sandbox-session/control-plane-preparing.js';
import {
  applyPendingInteractionEvent,
  pendingInteractionsSchema,
  type PendingInteractions,
} from '../../sandbox-session/sandbox-control-event.js';
import { handleCommandsAvailable } from '../../session/ingest-handlers/commands-available.js';
import { createMessageId } from '../../session/message-id.js';
import { generateSessionTitle } from '../../session/generate-session-title.js';
import type {
  MessageResultRPCResponse,
  SafeMessageResultResponse,
  TurnResultRPCResponse,
} from '../../session/message-result.js';
import { selectTurnMessage } from '../../session/message-result.js';
import { createSessionEventQueries, type SessionEventQueries } from './event-queries.js';
import {
  EVENT_PRUNE_BATCH_DELAY_MS,
  EVENT_PRUNE_NEXT_AT_KEY,
  EVENT_PRUNE_RETRY_MS,
  EVENT_PRUNABLE_COUNT_KEY,
  EVENT_RETENTION_KEEP,
  eventPruneDue,
} from './event-pruning.js';
import { createPreparationProgressRecorder } from '../../session/preparation-progress.js';
import { isControlSession, sessionIdFromDoName } from '../../session-identity.js';
import {
  createPreparationOutputBuffer,
  finalizePreparationAttempt,
  PREPARATION_OUTPUT_CACHE_MAX_ENTRIES,
  getPreparationSnapshots,
  listPreparationAttempts,
  readLatestPreparationAttemptForMessage,
  readPreparationAttempt,
  readPreparationSteps,
  type PreparationOutcome,
} from '../../session/preparation-history.js';
import type {
  CloudHostedStatusData,
  CloudStatusData,
  CommandsAvailableData,
  PreparationAttempt,
  PreparingStep,
  SessionStatus,
} from '../../shared/protocol.js';
import { closeWebSocketQuietly } from '../../shared/websocket-close.js';
import {
  CONTROL_PLANE_PREPARATION_DETAIL_MAX_LENGTH,
  CONTROL_PLANE_SETUP_EVENTS,
  CONTROL_PLANE_WRAPPER_FINALIZING_EVENT,
  controlPlaneAdmitAnswerPayloadSchema,
  controlPlaneAnswerPayloadSchema,
  controlPlaneCredentialSourceSchema,
  controlPlaneEventsNotificationSchema,
  controlPlaneNativeOperationSchema,
  controlPlaneOutcomeDiagnosticSchema,
  controlPlaneOutcomeSchema,
  controlPlanePromptPayloadSchema,
  controlPlaneRegistrationRouteSpecSchema,
  controlPlaneRouteNotificationSchema,
  controlPlaneRouteViewSchema,
  controlPlaneSetupEventSchema,
  controlPlaneWorkspaceStoppedPayloadSchema,
  type ControlPlaneAnswerPayload,
  type ControlPlaneAnswerReply,
  type ControlPlaneAnswerResult,
  type ControlPlaneAdmitAnswerPayload,
  type ControlPlaneCancelWorkspacePayload,
  type ControlPlaneCancelWorkspaceResult,
  type ControlPlaneContinuationAdmissionResult,
  type ControlPlaneControlResult,
  type ControlPlaneDeliverPayload,
  type ControlPlaneDeliverResult,
  type ControlPlaneDispatchResult,
  type ControlPlaneEventsNotification,
  type ControlPlaneKiloRequestInput,
  type ControlPlaneNativeOperation,
  type ControlPlaneOutcome,
  type ControlPlanePreparationStep,
  type ControlPlanePromptPayload,
  type ControlPlaneRouteUpdate,
  type ControlPlaneRouteNotification,
  type ControlPlaneRouteView,
  type ControlPlaneSessionRefPayload,
  type ControlPlaneReleasePayload,
  type ControlPlaneSetupCommandKind,
  type ControlPlaneSetupEvent,
  type ControlPlaneStatusResult,
  type ControlPlaneTerminalInput,
  type ControlPlaneWorktreeCaptureInput,
  type ControlPlaneWorkspaceStoppedPayload,
} from '../../shared/control-plane-protocol.js';
import { projectStoredRouteSpec } from '../../shared/runtime-profile.js';
import {
  worktreeBranchOperationResultSchema,
  type ControlPlaneWorktreeGitInput,
  type WorktreeBranchOperationResult,
} from '../../shared/worktree-git-operations.js';
import {
  matchesExpectedWorktree,
  nextRepositoryBase,
  withRepositoryBase,
  type AdoptWorktreeBaseRequest,
  type AdoptWorktreeBaseResponse,
  type WorktreeBranchOperationInput,
  type WorktreeBranchOperationResponse,
} from '../../session/worktree-branch-operation.js';

/** Bounded wake for a branch operation: idle sandboxes prepare async. */
const WORKTREE_GIT_PREPARE_TIMEOUT_MS = 90_000;
const WORKTREE_GIT_PREPARE_POLL_MS = 500;
import {
  COMPUTE_ADMISSION_TIMEOUT_MS,
  FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS,
  resolveControlPlaneTimers,
} from '../../shared/control-plane-timers.js';
import {
  SandboxStatusSnapshotSchema,
  sandboxStatusHasAllocation,
  type SandboxStatusSnapshot,
} from '../../shared/sandbox-status.js';
import type {
  WorkspaceBillingProjection,
  WorkspaceRuntimeStatus,
} from '../../shared/workspace-runtime-status.js';
import type { SessionId } from '../../types/ids.js';
import type { Env } from '../../types.js';
import type { StreamEvent, StoredEvent } from '../../websocket/types.js';
import {
  closeExpiredStreamViewers,
  createStreamHandler,
  formatStreamEvent,
  nextStreamViewerAlarm,
  type QueuedMessageSnapshot,
} from '../../websocket/stream.js';
import {
  NATIVE_DELIVERY_LIMITS,
  toNativePublicEvent,
} from '../../kilo-facade/native-event-source.js';
import { sandboxControlPeerNamespace } from '../peer-bindings.js';
import migrations from './drizzle/migrations';
import {
  acceptMessages,
  dueBackstopMessages,
  isTerminalMessage,
  nextBackstopAt,
  oldestOpenMessage,
  openMessages,
  queueMessage,
  queuedBoundReached,
  renderQueuedMessageContent,
  settleAcceptedUpTo,
  settleMessages,
  type MessageReduction,
  type SessionMessage,
  type SessionMessageState,
} from './messages.js';
import {
  admittedPayload,
  answerMessageIntent,
  answerPromptText,
  sameContinuationIntent,
} from './answers.js';
import {
  immediateFailureText,
  messageFailureText,
  specificWorkspaceSubtypeMessage,
} from './failure-messages.js';
import { projectMessageResult } from './message-result-projection.js';
import {
  parseMessageSettlement,
  serializeMessageSettlement,
  withMessageSettlements,
  type ControlPlaneReportFacts,
  type MessageSettlement,
} from './message-settlement.js';
import { setupCommandLabel } from './setup-command-label.js';
import {
  nextTransportRecovery,
  parseTransportRecovery,
  queuedStatusCheck,
  type TransportRecovery,
} from './transport-recovery.js';
import {
  createControlPlaneWorktreeChanges,
  type ControlPlaneWorktreeChanges,
  type SharedWorktreeChangesPeer,
  type WorktreeChangeStates,
  type WorktreeChangesRefreshRequest,
  type WorktreeChangesRefreshResult,
} from './worktree-changes.js';
import {
  worktreeChangesReadySchema,
  type WorktreeChangesReady,
} from '../worktree-changes-ready.js';
import {
  WORKSPACE_ARTIFACTS_CHANGED_EVENT,
  type WorkspaceArtifactsChanged,
} from '../sandbox/notifications.js';
import { createControlPlaneTerminals, type ControlPlaneTerminals } from './terminals.js';
import {
  checkUtsSocketRevocation,
  nextUtsSocketAlarm,
  recheckUtsSockets,
  setUtsSocketHeaders,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  utsSocketHeaderState,
  type UtsSocketRevocationChecker,
} from '../../uts-socket-revocation.js';
import { createControlPlanePreview, type ControlPlanePreview } from './preview.js';
import type {
  PreviewSandboxScope,
  PreviewTargetResult,
  ResolvedPreviewTarget,
} from '../sandbox/preview-target.js';
import { isTerminalSessionEligible } from '../../terminal/access.js';
import type { ListPreviewServicesOutput } from '../../shared/preview-services.js';
import { readWorktreeChildSessions } from './worktree-child-sessions.js';
import { buildControlPlaneMessageReport, reportAnchorForQueue } from './reports.js';
import { computeAccountLimitCodeEnabled } from '../../telemetry/control-plane-failure.js';
import {
  logOrganizationUnavailableCause,
  readOrganizationVisibilityFacts,
  type OrganizationVisibilityFacts,
} from '../../telemetry/organization-visibility.js';
import { assistantUnknownSubtypeRecord } from '../../telemetry/assistant-unknown.js';
import type { AssistantUnknownSubtype } from '../../shared/assistant-unknown-subtype.js';
import { resolveAssistantProviderOwnership } from '../../shared/assistant-failure.js';
import { getPgDb } from '../../db/pg.js';
import { createMessageCallbacks, lastSeenBranch, type MessageCallbacks } from './callbacks.js';
import {
  isLaunchObservation,
  nextRegistrationSpecForConfiguredBranch,
  nextRegistrationSpecForObservedBranch,
  shouldAdoptObservedBranch,
  type ObservedBranch,
} from './observed-branch.js';
import {
  createReportOutbox,
  readReportAnchor,
  writeReportAnchor,
  type ReportOutbox,
} from '../../sandbox-session/report-outbox.js';
import {
  CloudAgentRunContainerSchema,
  type CloudAgentRunContainer,
} from '@kilocode/worker-utils/cloud-agent-queue-report';
import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  cloudAgentChildSessions,
  cloudWakeups,
  controlPlaneMessages,
  costBackfillState,
  events,
  historyImport,
  sessionCostTotals,
} from './sqlite-schema.js';
import {
  decodeSessionHistoryCursor,
  readSessionMessagesPage,
  sessionHistoryPageInputSchema,
  type SessionMessagesPage,
} from './history.js';
import {
  readToolPartDetail,
  toolPartDetailInputSchema,
  type ToolPartDetail,
  type ToolPartDetailInput,
} from './tool-detail.js';
import type { ToolDisplayMode } from '../../shared/tool-display-projection.js';
import {
  HISTORY_HYDRATION_WAIT_MS,
  hydrateSessionHistory,
  markHistoryHydrated,
  readHistoryHydration,
} from './history-hydration.js';
import { persistSessionEvent, readNativeEventPayload } from './native-events.js';
import { createPartTextBuffer, type PartTextBuffer } from './part-text-buffer.js';
import {
  CHAT_EVENT_MAX_WAITERS,
  CHAT_EVENT_PAGE_BYTES,
  chatFeedEpoch,
  chatFeedStatus,
  createChatEventWaiters,
  pollChatEvents,
  readChatEventPage,
  type ChatEventPollResult,
  type ChatFeedCursor,
} from './chat-event-feed.js';
import { readToolRef, readTurnDigest, type ToolRefRead } from './turn-reads.js';
import {
  checkOwnedHistoryLineage,
  readStoredHistoryLineage,
  readStoredHistoryLineageState,
  type HistoryLineage,
  type StoredHistoryLineageState,
} from './history-lineage.js';
import { parseWipeLocator, runTransactionalWipe, type WipeLocator } from './transactional-wipe.js';
import { GcpKmsTransientError } from '@kilocode/encryption';
import { cloudAgentEnvelopeKeys, type EnvelopeKeys } from '../../kms-envelope.js';
import {
  buildControlPlaneSessionRegistration,
  controlPlaneSessionCreateInputSchema,
  controlPlaneSessionRegisterInputSchema,
  openRegistrationMcpServers,
  registrationBuilderRejectionReason,
  type ControlPlaneSessionCreateInput,
  type ControlPlaneSessionRegisterInput,
} from './registration.js';
import type { RegistrationRejectionReason } from './registration-rejection.js';
import {
  controlPlaneSandboxSelectionSchema,
  type ControlPlanePrepareInputWithSelection,
  type ControlPlaneSandboxSelection,
} from './sandbox-selection.js';
import type { GitCommitSigningAuthorization } from '../sandbox/sandbox-do.js';
import type {
  ControlRuntimeCredentialProxyFence,
  ControlRuntimeCredentialProxyFenceScope,
} from '../sandbox/session-peers.js';
import type { ScopeGrantView } from '../sandbox/scope-view.js';
import {
  logAlarmSchedule,
  logControlDiagnostic,
  sanitizeDiagnosticToken,
} from '../../sandbox-control/diagnostics.js';
import { readSentryIdentity } from '../../sentry-identity.js';

/** Where a committed message transition came from (legacy diagnostic field). */
type ControlPlaneMessageSource = 'coordinator' | 'wrapper_outcome' | 'operation_result';

const REGISTRATION_KEY = 'control_plane_session';
const DELETE_GENERATION_KEY = 'personal_delete_generation';
const DELETE_RECEIPT_PREFIX = 'personal_delete_receipt:';
type PersonalSessionDeletionIdentity = {
  ownerId: string;
  cloudAgentSessionId: string;
  kiloSessionId: string;
  workspaceId?: string;
};

type PersonalSessionDeletionReceipt = PersonalSessionDeletionIdentity & {
  generation: string | null;
};
type PersonalSessionDeletionTarget =
  | { kind: 'deleted'; receipt: PersonalSessionDeletionReceipt }
  | { kind: 'absent'; receipt: PersonalSessionDeletionReceipt }
  | { kind: 'live'; receipt: PersonalSessionDeletionReceipt };
const SESSION_METADATA_KEY = 'session_metadata';
/** A hosted root whose Session Sync precreate has not succeeded yet; retried by alarm and replay. */
const HOSTED_PRECREATE_PENDING_KEY = 'hosted_precreate_pending';
const HOSTED_PRECREATE_RETRY_AT_KEY = 'hosted_precreate_retry_at';
const HOSTED_PRECREATE_RECOVERY_AT_KEY = 'hosted_precreate_recovery_at';
const HOSTED_PRECREATE_FAILURES_KEY = 'hosted_precreate_failures';
const HOSTED_PRECREATE_INITIAL_RETRY_MS = 5_000;
const HOSTED_PRECREATE_MAX_RETRY_MS = 5 * 60_000;
const ROUTE_KEY = 'control_plane_route';
const TRANSPORT_RECOVERY_KEY = 'control_plane_transport_recovery_at';
const FACTORY_CHECK_KEY = 'factory_grant_check';
const FACTORY_SANDBOX_RETRY_KEY = 'factory_delivery_retry';
const FACTORY_COMPUTE_RETRY_KEY = 'factory_compute_delivery_retry';
const FACTORY_SANDBOX_RETRY_WINDOW_MS = 20_000;
const factorySandboxRetrySchema = z.object({ dueAt: z.number(), expiresAt: z.number() });
type FactoryDeliveryRetryKey = typeof FACTORY_SANDBOX_RETRY_KEY | typeof FACTORY_COMPUTE_RETRY_KEY;
const FACTORY_TERMINATION_KEY = 'factory_termination';
const FACTORY_DENIED = 'Factory workflow authorization denied';
const FACTORY_UNAVAILABLE = 'Factory workflow authorization could not be verified';
const FACTORY_STOP_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
const factoryTerminationSchema = z.object({
  reason: z.enum([FACTORY_DENIED, FACTORY_UNAVAILABLE]),
  settled: z.boolean(),
  cleanup: z
    .object({
      fence: factoryStopFenceSchema,
      dueAt: z.number(),
      attempts: z.number().int().nonnegative().default(0),
    })
    .nullable(),
});
const FACTORY_CHECK_INTERVAL_MS = 30_000;
const factoryCheckSchema = z.object({ dueAt: z.number().int().nonnegative(), retry: z.boolean() });
const CLOUD_STATUS_ENTITY_ID = 'cloud-status';
/** One replayable row for the chat's hosted storage state, latest value only. */
const CLOUD_HOSTED_STATUS_ENTITY_ID = 'cloud-hosted-status';
const SANDBOX_UNREACHABLE = 'sandbox_unreachable';
const sandboxUnreachableStatusSchema = z.object({
  cloudStatus: z.object({ type: z.literal('error'), message: z.literal(SANDBOX_UNREACHABLE) }),
});
const PENDING_INTERACTIONS_KEY = 'session_pending_interactions';
const AVAILABLE_COMMANDS_KEY = 'available_commands';
const ROOT_STATUS_KEY = 'session_root_status';
/** Workspace Stop authority: newest epoch/at and the attempts it retired. */
const WORKSPACE_STOP_STATE_KEY = 'control_plane_workspace_stop_state';
const WORKSPACE_STOPPED_ATTEMPTS_MAX = 8;
const workspaceStopStateSchema = z
  .object({
    epoch: z.number().int().nonnegative(),
    at: z.number().int().nonnegative(),
    attempts: z.array(z.string().min(1)).max(WORKSPACE_STOPPED_ATTEMPTS_MAX),
  })
  .strict();
type WorkspaceStopState = z.infer<typeof workspaceStopStateSchema>;
const EVENT_RECEIPT_PREFIX = 'native_event_receipt/';
/**
 * A delivery is retried only until `expiresAt`, but an attempt can wait in this DO's queue past it.
 * Receipts outlive the deadline so a late attempt still applies once and its retry cannot repeat it.
 */
const EVENT_RECEIPT_RETENTION_MS = 5 * 60_000;
/** The Sandbox DO answers a status request for a sandbox with no owner yet with this status. */
const SANDBOX_STATUS_NOT_ALLOCATED = 409;
/**
 * Cap on uploads waiting for a lineage row. Each waiter is two words of memory and no timer work
 * beyond its own deadline, so this only bounds a pathological caller; past it the read answers
 * what is stored now, exactly as before.
 */
const LINEAGE_WAITER_MAX = 64;

/**
 * Kilo's last root `session.status` type; `settled` once an accepted message settled after it,
 * so a stored `busy` no longer describes Cloud work.
 */
const rootStatusSchema = z.object({ type: z.string(), settled: z.boolean() });
type RootStatus = z.infer<typeof rootStatusSchema>;

const workspaceArtifactsChangedSchema = z
  .object({ revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) })
  .strict();

const rootStatusEventSchema = z.object({
  sessionID: z.string(),
  status: z.object({ type: z.string() }),
});
/** Tombstone written by the transactional wipe; survives with the generation. */
export const WIPE_LOCATOR_KEY = 'control_plane_wipe_locator';

/** Wrapper setup-command lifecycle events the Session DO renders itself. */
const SETUP_EVENT_TYPES: ReadonlySet<string> = new Set([
  CONTROL_PLANE_SETUP_EVENTS.started,
  CONTROL_PLANE_SETUP_EVENTS.output,
  CONTROL_PLANE_SETUP_EVENTS.finished,
]);

/**
 * The command kind a setup event belongs to. Missing on older wrappers, which
 * only send these events for the fatal, pre-command-policy setup path.
 */
type SetupCommandKind = ControlPlaneSetupCommandKind;

const SETUP_COMMAND_PHASES: Record<SetupCommandKind, string> = {
  build: 'setup_commands',
  session_setup: 'session_setup_commands',
  start: 'start_commands',
};
const SETUP_COMMAND_PHASE_TITLES: Record<SetupCommandKind, string> = {
  build: 'Running build commands',
  session_setup: 'Running session setup',
  start: 'Running start commands',
};
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function setupCommandPhase(kind: SetupCommandKind | undefined): string {
  return kind === undefined ? 'setup_commands' : SETUP_COMMAND_PHASES[kind];
}

function setupCommandPhaseTitle(kind: SetupCommandKind | undefined): string {
  return kind === undefined ? 'Running setup commands' : SETUP_COMMAND_PHASE_TITLES[kind];
}

/** Public `PreparingStep` for a control-plane route preparation step (spec §10). */
const PREPARING_STEP_PUBLIC: Record<ControlPlanePreparationStep, string> = {
  sandbox_create: 'sandbox_provision',
  environment_snapshot: 'environment_snapshot',
  sandbox_start: 'sandbox_boot',
  snapshot_fallback: 'snapshot_fallback',
  clone: 'cloning',
  restore: 'workspace_restore',
  checkout: 'branch',
  setup: 'setup_commands',
  snapshot: 'workspace_backup',
  kilo_runtime: 'kilo_server',
  kilo_session: 'kilo_session',
  workspace_reset: 'workspace_reset',
};

const PREPARING_STEP_MESSAGE: Record<ControlPlanePreparationStep, string> = {
  sandbox_create: 'Creating sandbox',
  environment_snapshot: 'Checking the environment snapshot',
  sandbox_start: 'Starting sandbox',
  snapshot_fallback: 'Retrying without a snapshot',
  clone: 'Cloning repository',
  restore: 'Updating repository',
  checkout: 'Checking out branch',
  setup: 'Running setup commands',
  snapshot: 'Saving repository for faster starts',
  kilo_runtime: 'Starting Kilo runtime',
  kilo_session: 'Preparing Kilo session',
  workspace_reset: 'Workspace files were reset',
};

/**
 * The one owner of the route-step → public-step mapping (spec §10): both the
 * live `cloud.status` emit and the connect-replay `cloud.status` derive it
 * here, so the two paths cannot diverge.
 */
function publicPreparationStep(step: ControlPlanePreparationStep | undefined): string | undefined {
  return step === undefined ? undefined : PREPARING_STEP_PUBLIC[step];
}

/**
 * The route state to persist for a view. A preparing view's live detail is not
 * route state, and a preparing view that names no step (a repeated `prepare`)
 * keeps the step its attempt already reached.
 */
function persistedRouteView(
  view: ControlPlaneRouteView,
  previous: ControlPlaneRouteView
): ControlPlaneRouteView {
  if (view.state !== 'preparing') return view;
  const step =
    view.step ??
    (previous.state === 'preparing' && previous.attemptId === view.attemptId
      ? previous.step
      : undefined);
  return {
    state: 'preparing',
    attemptId: view.attemptId,
    ...(step === undefined ? {} : { step }),
    ...(view.container === undefined ? {} : { container: view.container }),
  };
}

/** DO-only session creation input; the Worker builds it from session metadata. */
export const controlPlaneSessionRegistrationSchema = z
  .object({
    sandboxId: z.string().min(1).max(256),
    spec: controlPlaneRegistrationRouteSpecSchema,
    credentials: controlPlaneCredentialSourceSchema,
    /** Worker-selected provider pin (H1/H2); the DO applies it, never re-decides it. */
    sandboxSelection: controlPlaneSandboxSelectionSchema.optional(),
    /** The admitted repository environment; DO-private, for snapshot selection only. */
    environment: environmentReferenceSchema.optional(),
    profileId: z.uuid().optional(),
  })
  .strict();
export type ControlPlaneSessionRegistration = z.infer<typeof controlPlaneSessionRegistrationSchema>;

/**
 * A registration read back from storage carries the runtime skills written
 * under an earlier path rule and runtime agents whose slug the CLI owns; it
 * keeps the entries the current rules accept so the session still loads its
 * identity and spec. The registration that arrives from the Worker is parsed
 * with the strict schema above.
 */
function parseStoredControlPlaneSessionRegistration(
  raw: unknown
): ReturnType<typeof controlPlaneSessionRegistrationSchema.safeParse> {
  const parsed = controlPlaneSessionRegistrationSchema.safeParse(raw);
  if (parsed.success) return parsed;
  if (typeof raw !== 'object' || raw === null || !('spec' in raw)) return parsed;
  return controlPlaneSessionRegistrationSchema.safeParse({
    ...raw,
    spec: projectStoredRouteSpec(raw.spec),
  });
}

function statusWorkspaceIdentity(registration: ControlPlaneSessionRegistration | null) {
  return registration === null
    ? null
    : workspaceSnapshotIdentity(
        registration.sandboxId,
        registration.spec.directory,
        registration.credentials
      );
}

const LEGACY_CHILD_REGISTRY_EXPORT_LIMIT = 1_000;

export type ControlPlaneSendResult =
  | { type: 'ok' }
  | { type: 'session-not-found' }
  | { type: 'bot-runtime-stopped' }
  | { type: 'queue-full' };

export type RuntimeTokenPreflightOutcome =
  | string
  | null
  | { type: 'revoked' }
  | { type: 'unavailable' };

/**
 * Create/register failure in the legacy `AdmissionFailure` shape (M2): the
 * boundary is always `registration`, and only validation failures use
 * `BAD_REQUEST`. Non-validation errors throw so the Worker retries.
 */
export type ControlPlaneSessionCreateFailure = {
  success: false;
  code: 'NOT_FOUND' | 'BAD_REQUEST' | 'INTERNAL';
  error: string;
  failureBoundary: 'registration';
};

/** Result of the Worker-facing create RPC (M2), compatible with C1's consumer. */
export type ControlPlaneSessionCreateResult =
  | DurableAdmissionAck
  | ControlPlaneSessionCreateFailure;

/** Sibling registration result: no message is admitted, so there is no ack shape. */
export type ControlPlaneSessionRegisterResult =
  | { success: true }
  | (ControlPlaneSessionCreateFailure & {
      rejectionReason: RegistrationRejectionReason;
      /** Present when the authorization seal could not be read because its secret read failed. */
      secretFailure?: SecretReadFailure;
    });

export type ControlPlaneSessionSnapshot =
  | { type: 'session-not-found' }
  | {
      type: 'found';
      sessionId: string;
      route: ControlPlaneRouteView;
      messages: Array<{
        messageId: string;
        state: SessionMessageState;
        createdAt: number;
        acceptedAt: number | null;
        settledAt: number | null;
        reason: string | null;
      }>;
      /** Durability watermark: latest stored event id, or null when none. */
      latestEventId: number | null;
      updateCursor: number;
      totalCostMicrodollars: number;
      title?: string;
    };

type FoundSessionSummary = Omit<
  Extract<ControlPlaneSessionSnapshot, { type: 'found' }>,
  'messages'
>;

export type ControlPlaneSessionMetadataSummary = {
  metadata: SessionMetadata | null;
  snapshot: { type: 'session-not-found' } | FoundSessionSummary;
  currentMessage: { messageId: string; state: 'accepted' | 'queued' } | null;
  /**
   * Session Sync refused this session's hosted creation because its tenant storage budget is
   * exhausted. The reading surface shows the user why this chat's history is not being saved.
   */
  hostedStorageLimit: boolean;
};

/** One session-level personal commit-signing decision for the facade route. */
export type SessionGitCommitSigningAuthorization =
  | GitCommitSigningAuthorization
  | {
      type: 'denied';
      reason: 'handle_invalid' | 'runtime_binding_changed';
      sandboxId?: string;
    }
  | { type: 'unavailable' };

/**
 * Session DO -> Sandbox DO (spec §10). Resolved from the production
 * `SANDBOX_CONTROL` binding; tests may inject a fake through `sandboxPeerFor`.
 */
export type ControlPlaneSandboxPeer = SharedWorktreeChangesPeer & {
  getAllocationState(): Promise<AllocationView>;
  stopFactoryAllocation(input: FactoryStopFence): Promise<FactoryStopResult>;
  endWakeup?(sessionId: string, id: string): Promise<void>;
  status(payload: ControlPlaneSessionRefPayload): Promise<ControlPlaneStatusResult>;
  prepare(input: ControlPlanePrepareInputWithSelection): Promise<ControlPlaneRouteView>;
  deliver(
    payload: ControlPlaneDeliverPayload,
    capability?: string
  ): Promise<ControlPlaneDeliverResult>;
  abort(
    payload: ControlPlaneSessionRefPayload,
    capability?: string
  ): Promise<ControlPlaneDispatchResult>;
  /** Workspace Stop during preparation; returns the durable stop epoch. */
  cancelWorkspace(
    payload: ControlPlaneCancelWorkspacePayload
  ): Promise<ControlPlaneCancelWorkspaceResult>;
  answer(
    payload: ControlPlaneAnswerPayload,
    capability?: string
  ): Promise<ControlPlaneAnswerResult>;
  release(payload: ControlPlaneReleasePayload, capability?: string): Promise<void>;
  /** H4: the Sandbox DO returns the connected allocation fence for a bound handle. */
  getRuntimeCredentialProxyFence(input: {
    ownerId: string;
    sessionId: string;
    kiloSessionId: string;
    directory: string;
    handle: string;
    /** The platform-added sandbox egress proof, when the request carried one. */
    originProof?: string;
    purpose?: 'presence-runner';
  }): Promise<ControlRuntimeCredentialProxyFenceScope | null>;
  /** Admits one personal commit-signing attempt behind the strict egress proof gate. */
  authorizeGitCommitSigning(input: {
    sessionId: string;
    fence: ControlRuntimeCredentialProxyFence;
    /** The runtime proxy origin header, for a provider that stamps one. */
    originProof?: string;
    /** The stack proxy grant row, for an AWS EC2 sandbox. */
    awsProof?: { instanceId: string; allocationId: string };
  }): Promise<GitCommitSigningAuthorization>;
  /**
   * Asks the Sandbox DO to serve the handle on behalf of a surviving member of
   * the scope when this Session DO cannot resolve it locally.
   */
  resolveScopeHandle(input: {
    handle: string;
    originProof?: string;
    purpose?: 'presence-runner';
    /** The service that receives the backing token. */
    destination?: RuntimeTokenDestination;
  }): Promise<ScopeHandleResolution>;
  /**
   * Binds one chat's Session Sync lease to the Sandbox DO's own current active incarnation and
   * returns whether it did. The upload authorization asks for this when no lease is bound yet, so
   * the caller never supplies the incarnation.
   */
  ensureSessionSyncLeaseForSession(sessionId: string): Promise<SessionSyncLeaseBindResult>;
  /** The locator a wiped issuer uses to keep resolving through a survivor. */
  getAcceptedHandleIssuerLocator(issuerSessionId: string): Promise<{
    scopeId: string;
    allocationId: string;
    wrapperInstanceId: string;
    expiresAt: number;
  } | null>;
  /** B10: forwards one worktree-change request to the wrapper. */
  worktreeCapture(input: ControlPlaneWorktreeCaptureInput): Promise<ControlPlaneControlResult>;
  /** Forwards one Sync/Restack branch operation to the wrapper. */
  worktreeGit(input: ControlPlaneWorktreeGitInput): Promise<ControlPlaneControlResult>;
  /** B10: forwards one terminal request to the wrapper. */
  terminal(input: ControlPlaneTerminalInput): Promise<ControlPlaneControlResult>;
  /** B10: forwards one allowlisted native read to the live wrapper. */
  kiloRequest(input: ControlPlaneKiloRequestInput): Promise<ControlPlaneControlResult>;
  /** Resolves the preview provider coordinates for this sandbox (off the op queue). */
  previewTarget(scope: PreviewSandboxScope): Promise<PreviewTargetResult>;
  /** Lists live listening services through the bound wrapper (never wakes an allocation). */
  previewServices(scope: PreviewSandboxScope): Promise<ListPreviewServicesOutput>;
  /** B10: the wrapper identity bound to the connected allocation. */
  getWrapperId(): Promise<string | null>;
  /** B10: the public sandbox status snapshot projected from the allocation. */
  getStatusSnapshot(identity?: WorkspaceSnapshotIdentity | null): Promise<SandboxStatusSnapshot>;
  /** Passive billing projection for the workspace that owns this sandbox. */
  getWorkspaceBillingProjection(): Promise<WorkspaceBillingProjection | null>;
  /**
   * Passive status for a workspace that may have no chat. A workspace placed
   * before its first chat has no Session DO to read through.
   */
  getWorkspaceSandboxStatus(): Promise<{ runtime: WorkspaceRuntimeStatus }>;
  /**
   * Removes the workspace snapshot descriptor for this session's workspace on
   * explicit user action ("Start fresh"). The Sandbox DO only deletes on this
   * call, never as a side effect of work; the next start uses the environment
   * snapshot or the base image.
   */
  removeWorkspaceSnapshot(payload: ControlPlaneSessionRefPayload): Promise<{ success: true }>;
  /**
   * The capture time of the workspace snapshot descriptor that a "Start fresh"
   * action would discard, or null when the workspace has none.
   */
  getWorkspaceSnapshotRecovery(
    payload: ControlPlaneSessionRefPayload
  ): Promise<{ capturedAt: number | null } | null>;
  fetch(request: Request): Promise<Response>;
};

/** Native attach snapshot handed to the per-user Kilo facade (spec §10). */
export type NativeSnapshot = {
  oversized: boolean;
  fence: number | null;
  events: StreamEvent[];
  continuation?: NativeSnapshotCursor;
  sessionStatus?: SessionStatus;
  questions?: unknown[];
  permissions?: unknown[];
  /**
   * The requested root Kilo session is not this DO's registration. `fence: null`
   * is also an empty log, so a stopped registration needs its own signal.
   */
  stopped?: boolean;
};

export type NativeSnapshotCursor = {
  fence: number | null;
  phase: 'log' | 'updates' | 'removals';
  fromId: number;
};

export const CONTROL_PLANE_NATIVE_SNAPSHOT_MAX_BYTES = NATIVE_DELIVERY_LIMITS.eventBytes;

/**
 * Cap on the stream rows the first history page appends. The page's own budget
 * is reduced by their measured size, so the whole response stays inside the
 * history page bound.
 */
const MAX_SNAPSHOT_ROWS_BYTES = 256 * 1024;

type SessionMessageRow = typeof controlPlaneMessages.$inferSelect;

/**
 * A bounded transport pass. The alarm pass owns the durable obligation it runs.
 * `outcome` is `answered` once a Sandbox RPC returns, and `unanswered` once
 * the pass asks for another recovery pass; `unanswered` is final.
 */
type TransportPass = {
  deadlineAt: number;
  scheduleRecovery: boolean;
  recovery?: TransportRecovery;
  outcome?: 'answered' | 'unanswered';
};

function markAnswered(pass: TransportPass): void {
  pass.outcome ??= 'answered';
}

function parseStoredRunContainer(raw: string | null): CloudAgentRunContainer | undefined {
  if (raw == null) return undefined;
  try {
    const parsed = CloudAgentRunContainerSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function rowToMessage(row: SessionMessageRow): SessionMessage {
  const container = parseStoredRunContainer(row.container);
  return {
    messageId: row.message_id,
    intent: controlPlanePromptPayloadSchema.parse(JSON.parse(row.intent)),
    state: row.state,
    createdAt: row.created_at,
    acceptedAt: row.accepted_at,
    settledAt: row.settled_at,
    reason: row.reason,
    ...(row.billing_failure == null
      ? {}
      : { billingFailure: readCustomerBillingFailure(row.billing_failure) }),
    ...(container === undefined ? {} : { container }),
    settlement: parseMessageSettlement(row.settlement),
  };
}

function messageToRow(message: SessionMessage): SessionMessageRow {
  return {
    message_id: message.messageId,
    intent: JSON.stringify(message.intent),
    state: message.state,
    created_at: message.createdAt,
    accepted_at: message.acceptedAt,
    settled_at: message.settledAt,
    reason: message.reason,
    billing_failure:
      message.billingFailure === undefined ? null : JSON.stringify(message.billingFailure),
    container: message.container === undefined ? null : JSON.stringify(message.container),
    settlement: serializeMessageSettlement(message.settlement),
  };
}

function createFailure(
  code: ControlPlaneSessionCreateFailure['code'],
  error: string
): ControlPlaneSessionCreateFailure {
  return { success: false, code, error, failureBoundary: 'registration' };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Invalid session metadata';
}

/** The stored metadata carries the admitted initial message id for M3 replay. */
function withInitialMessageId(metadata: SessionMetadata, messageId: string): SessionMetadata {
  return { ...metadata, initialMessage: { ...(metadata.initialMessage ?? {}), id: messageId } };
}

/** Repository fingerprint mirroring the legacy register guard (M3). */
function repositoryFingerprint(repository: SessionMetadata['repository']): string {
  if (repository === undefined) return 'none';
  switch (repository.type) {
    case 'github': {
      const identity = `github:${repository.repo}:${repository.githubIntegrationId ?? ''}:${
        repository.githubAccessPurpose ?? 'workflow'
      }:${repository.allowUserAuthorization === true ? 'user' : 'installation'}`;
      return repository.expectedHeadSha === undefined
        ? identity
        : `${identity}:${repository.expectedHeadSha}`;
    }
    case 'bitbucket': {
      const identity = `bitbucket:${repository.workspaceUuid}:${repository.repositoryUuid}:${
        repository.bitbucketIntegrationId ?? ''
      }`;
      return repository.reviewTarget
        ? `${identity}:${repository.reviewTarget.pullRequestId}:${repository.reviewTarget.expectedHeadSha}`
        : identity;
    }
    case 'gitlab':
    case 'git':
      return `${repository.type}:${normalizeGitUrl(repository.url)}`;
  }
}

function sameRepository(
  a: SessionMetadata['repository'],
  b: SessionMetadata['repository']
): boolean {
  return repositoryFingerprint(a) === repositoryFingerprint(b);
}

type PendingInteractionCollection = 'questions' | 'permissions';

/** The pending-set entry an answer resolves: its collection and its id. */
function pendingInteractionTarget(reply: ControlPlaneAnswerReply): {
  collection: PendingInteractionCollection;
  id: string;
} {
  return reply.action === 'permission'
    ? { collection: 'permissions', id: reply.permissionId }
    : { collection: 'questions', id: reply.questionId };
}

/** The event that removes an answer's interaction from the pending set. */
function pendingInteractionResolvedEvent(reply: ControlPlaneAnswerReply): {
  type: string;
  properties: Record<string, unknown>;
} {
  switch (reply.action) {
    case 'answer':
      return { type: 'question.replied', properties: { requestID: reply.questionId } };
    case 'reject':
      return { type: 'question.rejected', properties: { requestID: reply.questionId } };
    case 'permission':
      return { type: 'permission.replied', properties: { requestID: reply.permissionId } };
  }
}

/** Static `unknown` presentation when no Sandbox DO can answer (spec Sandbox Status). */
function unavailableStatusSnapshot(): SandboxStatusSnapshot {
  return {
    status: 'unknown',
    provider: 'Unknown',
    observedAt: Date.now(),
    detailCode: 'status_unavailable',
    inactivityTimeoutMs: null,
    estimatedSleepAt: null,
  };
}

export type SessionRuntimeAuthorizationStatus = {
  state: 'legacy' | 'active' | 'expired' | 'revoked';
  id?: string;
  /** The workspace whose Cloud Agent authority a user send in this chat may renew. */
  workspaceSessionId?: string;
};

export type ContinuationPreflight = {
  metadata: SessionMetadata | null;
  runtimeAuthorization: SessionRuntimeAuthorizationStatus;
};

export class SandboxSessionV2 extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    markRetryable(
      this.prototype.getMetadata,
      this.prototype.getFactoryQuestions,
      this.prototype.getAvailableCommands,
      this.prototype.exportWorkspaceAuthoritySeed,
      this.prototype.getSessionSyncDescendantState,
      this.prototype.hasSessionSyncDescendant,
      this.prototype.getWakeup,
      this.prototype.getSessionHistorySource,
      this.prototype.getPreparationAttempts,
      this.prototype.getLatestPreparationAttempt
    );
    /* oxlint-enable typescript/unbound-method */
  }

  /** Retry instants for obligations that failed and have not succeeded since. */
  private readonly alarmBackoffUntil = new Map<SessionAlarmObligation, number>();
  readonly sessionId: SessionId;
  private readonly db: DrizzleSqliteDODatabase;
  private readonly wakeups: ReturnType<typeof createCloudWakeups>;
  private readonly eventQueries: SessionEventQueries;
  /**
   * Uploads waiting for a descendant's lineage row, by uploaded kilo session id. Memory only: a
   * woken read is the same read a later upload performs, and a lost waiter keeps the immediate
   * answer the read would have given before this wait existed.
   */
  private readonly lineageWaiters = new Map<string, Set<() => void>>();
  private lineageWaiterCount = 0;
  /** Streamed part text not yet in its row. Flush it before reading stored history. */
  private readonly partText: PartTextBuffer;
  /** `/v1` event-feed polls waiting for the next change. Memory only. */
  private readonly chatEventWaiters = createChatEventWaiters({
    max: CHAT_EVENT_MAX_WAITERS,
    onEvict: waiting =>
      logger
        .withFields({ event: 'cloud_agent_sandbox_v1_event_waiter_evicted', waiting })
        .warn('Chat event waiter evicted at the per-chat cap'),
  });
  private readonly initialized: Promise<void>;
  private readonly operations: { tail: Promise<unknown> } = { tail: Promise.resolve() };
  /** One capped diagnostic line per session per interval (see `chain-timing.ts`). */
  private readonly chainTiming: SessionChainTiming = createSessionChainTiming({
    emit: report => this.emitChainTiming(report),
    emitFailure: error => this.emitChainTimingFailure(error),
  });
  private registration: ControlPlaneSessionRegistration | null = null;
  private metadata: SessionMetadata | null = null;
  /** Present only after the transactional wipe of an issuer with accepted handles. */
  private wipeLocator: WipeLocator | null = null;
  private runtimeAuthorization: RuntimeAuthorization | undefined;
  private readonly botRuntime;
  private messages: SessionMessage[] = [];
  private route: ControlPlaneRouteView = { state: 'unknown' };
  private workspaceStop: WorkspaceStopState = { epoch: 0, at: 0, attempts: [] };
  private transportRecovery: TransportRecovery | null = null;
  private pendingInteractions: PendingInteractions | undefined;
  private availableCommands: CommandsAvailableData = { commands: [] };
  private rootStatus: RootStatus | undefined;
  /**
   * Latest transcript write, for the list row's activity time. Memory only:
   * the list status snapshot keeps the last published value across eviction.
   */
  private transcriptActivityAt: number | undefined;
  /** A Kilo v2 rename of the root not yet handed to the list status outbox. */
  private pendingRootRename: string | undefined;
  /** Serializes observed-branch row mirrors so an older adoption cannot land last. */
  private branchMirrorChain: Promise<void> = Promise.resolve();
  private readonly historyHydrations = new Map<string, Promise<void>>();
  /** The runtime Session Ingest token minted last (session-ingest-runtime-token.ts). */
  private readonly sessionIngestRuntimeHeld: HeldRuntimeTokenContainer = { current: null };
  /** Report obligations for terminal messages (plan B5); repair is best effort. */
  private readonly reportOutbox: ReportOutbox;
  private readonly listStatusOutbox: ReturnType<typeof createSessionListStatusOutbox>;
  /** Wakeup, activity and sandbox-status pushes for the browser's user socket. */
  private readonly liveState: ReturnType<typeof createSessionLiveStatePublisher>;
  /** The open sandbox status stream this object proxies to the user socket. */
  private sandboxStatusSubscription: WebSocket | null = null;
  private sandboxStatusSubscriptionOpening = false;
  private sandboxStatusRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Settles the reopen task when its timer is cancelled; `false` skips the reopen. */
  private sandboxStatusRetryResolve: ((fire: boolean) => void) | null = null;
  private sandboxStatusReopenAttempted = false;
  /** The Kilo v2 root's session card summary, published with the list status. */
  private readonly nativeLiveSummary: NativeLiveSummary;
  private readonly runtimeHarnessRecorder: ReturnType<typeof createRuntimeHarnessRecorder>;
  /** Terminal callback outbox (plan B5); one job per drained batch. */
  private readonly messageCallbacks: MessageCallbacks;
  /** Worktree-changes projection from the shared event log (plan B10). */
  private readonly worktreeChanges: ControlPlaneWorktreeChanges;
  /** Terminal records and the browser/wrapper bridge (plan B10). */
  private readonly terminals: ControlPlaneTerminals;
  /** Preview eligibility and target resolution through the Sandbox DO. */
  private readonly preview: ControlPlanePreview;
  /** Generation of the in-flight preparation, for the worktree-change hooks. */
  private worktreePreparationGeneration: number | undefined;
  /**
   * Step-continuity recorders per route attempt. They own only the live step
   * projection and the materialized attempt snapshots. The row's open/close
   * transitions are driven by the route view (see `applyView`), so a lost map
   * on eviction cannot leave a preparation row running: the previous persisted
   * route still names the attempt to finalize.
   */
  private readonly preparationRecorders = new Map<
    string,
    ReturnType<typeof createPreparationProgressRecorder>
  >();
  /**
   * Coalesces streamed setup-command output snapshots: live chunks broadcast
   * immediately, while SQLite upserts and 64 KB tail compaction run once per
   * interval, lifecycle transition, or preparation snapshot read.
   */
  private readonly preparationOutputBuffer: ReturnType<typeof createPreparationOutputBuffer>;
  /**
   * Resolved command step ids for the fast output path, keyed by attempt,
   * phase, and command. Cleared on every preparation lifecycle transition.
   */
  private readonly setupOutputSteps = new Map<
    string,
    { stepId: string; triggerMessageId: string; step: PreparingStep }
  >();

  /**
   * Sandbox-peer factory. The default resolves the production `SANDBOX_CONTROL`
   * binding; tests inject a fake to drive the Session DO without a sandbox.
   */
  sandboxPeerFor: (
    sandboxId: string,
    options?: DurableObjectNamespaceGetDurableObjectOptions
  ) => ControlPlaneSandboxPeer | null = (sandboxId, options) =>
    this.resolveSandboxPeer(sandboxId, options);

  /**
   * Account-profile inputs for a failed `organization_unavailable` turn. The
   * default reads PostgreSQL through Hyperdrive; tests inject a fake to drive
   * slow and failed reads without a database.
   */
  organizationVisibilityFacts: (input: {
    userId: string;
    organizationId: string;
  }) => Promise<OrganizationVisibilityFacts> = input =>
    readOrganizationVisibilityFacts(getPgDb(this.env), input);

  /**
   * The one writer of this session's Session Sync producer lease. Only the Sandbox DO's ordered
   * `hello`/route bind may advance it; upload authorization only reads it.
   */
  private readonly hostedLease = createHostedLeaseCoordinator({
    key: SESSION_SYNC_LEASE_KEY,
    storage: this.ctx.storage.kv,
    transitionId: hostedLeaseTransitionId,
    advance: async call => {
      const identity = this.hostedSessionIdentity();
      if (identity === null) return { ok: false, kind: 'unavailable', code: 'unregistered' };
      const deadlineAt = Date.now() + Math.max(0, call.timeoutMs);
      return await this.runHostedCreation<HostedLeaseAdvanceOutcome>(async () => {
        if (call.signal.aborted) return { ok: false, kind: 'unavailable', code: 'timeout' };
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) return { ok: false, kind: 'unavailable', code: 'timeout' };
        // A refusal recorded by either path makes this a probe instead of a create: a backfilled
        // row is bound, and a missing one is reported without another refused precreate.
        const refused = readHostedRefusal(this.ctx.storage.kv) !== undefined;
        const outcome = await advanceHostedLease(this.env, this.ctx, {
          ...identity,
          allocationID: call.allocationID,
          wrapperInstanceID: call.wrapperInstanceID,
          expectedEpoch: call.expectedEpoch,
          transitionId: call.transitionId,
          recoverMissing: !refused,
          timeoutMs: remaining,
          signal: call.signal,
        });
        if (outcome.ok) {
          if (refused && clearHostedRefusal(this.ctx.storage.kv)) {
            this.emitHostedStorageLimit(false);
          }
          return outcome;
        }
        if (outcome.kind === 'refused') {
          if (recordHostedRefusal(this.ctx.storage.kv, outcome.code)) {
            this.emitHostedStorageLimit(true);
          }
          return { ok: false, kind: 'not_hosted', code: outcome.code };
        }
        return { ok: false, kind: outcome.kind, code: outcome.code };
      });
    },
  });

  /**
   * Serializes the two hosted creation paths. The registration's background precreate and a lease
   * bind started by the same sandbox hello would otherwise both pass the refusal check before
   * either receives the tenant's decision and make two refused attempts.
   */
  private hostedCreationTail: Promise<unknown> = Promise.resolve();

  private runHostedCreation<T>(work: () => Promise<T>): Promise<T> {
    const run = this.hostedCreationTail.then(work, work);
    this.hostedCreationTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sessionId = sessionIdFromDoName(ctx.id.name ?? ctx.id.toString()) as SessionId;
    this.botRuntime = createBotSessionRuntime(ctx, env, this.sessionId);
    this.db = drizzle(ctx.storage, { logger: false });
    this.wakeups = createCloudWakeups(this.db);
    this.eventQueries = createSessionEventQueries(this.db, ctx.storage, {
      // A prunable write that overflows the window schedules its own sweep;
      // nothing else ever arms an alarm for retention.
      onPrunableOverflow: () => {
        this.armAlarm().catch(error => {
          logger
            .withFields({ sessionId: this.sessionId, error: errorMessage(error) })
            .warn('Failed to arm the event retention alarm');
        });
      },
    });
    this.partText = createPartTextBuffer({
      queries: this.eventQueries,
      onFlushError: error =>
        logger
          .withFields({ sessionId: this.sessionId, error: errorMessage(error) })
          .error('Streamed part text flush failed'),
    });
    this.preparationOutputBuffer = createPreparationOutputBuffer({
      eventQueries: this.eventQueries,
      sessionId: this.sessionId,
      broadcast: event => this.broadcast(event),
    });
    this.reportOutbox = createReportOutbox({
      storage: ctx.storage,
      getQueue: () => this.env.CLOUD_AGENT_REPORT_QUEUE,
    });
    this.listStatusOutbox = createSessionListStatusOutbox({
      storage: ctx.storage,
      publish: update => sessionIngest(this.env, this.ctx).publishCloudAgentSessionStatus(update),
      publishMetadata: update => this.mirrorHostedMetadata(update),
    });
    this.liveState = createSessionLiveStatePublisher({
      storage: ctx.storage,
      cloudAgentSessionId: this.sessionId,
      publish: update => {
        // The registration carries the owner even before metadata is hydrated.
        const kiloUserId = this.metadata?.identity.userId ?? this.registration?.credentials.userId;
        if (kiloUserId === undefined)
          throw new Error('Live-state publication requires a registered session owner');
        return sessionIngest(this.env, this.ctx).publishCloudAgentSessionLiveState({
          kiloUserId,
          update,
        });
      },
      schedule: task => this.ctx.waitUntil(task),
    });
    this.nativeLiveSummary = createNativeLiveSummary(ctx.storage);
    this.runtimeHarnessRecorder = createRuntimeHarnessRecorder({
      storage: ctx.storage,
      record: params => sessionIngest(this.env, this.ctx).recordCloudAgentSessionHarness(params),
    });
    this.messageCallbacks = createMessageCallbacks({
      storage: ctx.storage,
      getMetadata: () => this.metadata,
      getCallbackQueue: () => this.env.CALLBACK_QUEUE,
      signJob: job => signQueueMessage(this.env, CALLBACK_PROVENANCE_QUEUE, job),
      getWebhookCallbackSenderAuth: () => webhookCallbackSenderAuth(this.env),
      computeAccountLimitCodeEnabled: () => computeAccountLimitCodeEnabled(this.env),
      getTurnAssistantAnswersForUserMessage: (sessionId, kiloSessionId, parentMessageId) => {
        this.partText.flush();
        return this.eventQueries.getTurnAssistantAnswersForUserMessage(
          sessionId,
          kiloSessionId,
          parentMessageId
        );
      },
    });
    this.worktreeChanges = createControlPlaneWorktreeChanges({
      storage: ctx.storage,
      sessionId: this.sessionId,
      eventQueries: this.eventQueries,
      broadcast: event => this.broadcast(event),
      getMetadata: () => this.metadata,
      getDirectory: () => this.registration?.spec.directory,
      getSharedPeer: sandboxId => this.sandboxPeerFor(sandboxId),
      capture: (sandboxId, input) => this.captureWorktreeChanges(sandboxId, input),
      waitUntil: promise => this.ctx.waitUntil(promise),
    });
    this.terminals = createControlPlaneTerminals({
      state: ctx,
      sessionId: this.sessionId,
      getMetadata: () => this.metadata,
      getDirectory: () => this.registration?.spec.directory,
      getWrapperId: () => this.currentWrapperId(),
      isRouteReady: () => this.route.state === 'ready',
      getSandboxStatus: () => this.getSandboxStatus(),
      request: (sandboxId, input) => this.terminalRequest(sandboxId, input),
      checkUtsRevoked: this.utsSocketRevocationChecker(),
      armUtsSocketAlarm: () => this.armUtsSocketAlarm(),
    });
    this.preview = createControlPlanePreview({
      getMetadata: () => this.metadata,
      resolveTarget: (sandboxId, scope) => this.previewTargetFor(sandboxId, scope),
    });
    this.initialized = ctx.blockConcurrencyWhile(() => this.initializeStorage());
  }

  [readSentryIdentity]() {
    if (!this.metadata) return undefined;
    const { userId, orgId, sessionId } = this.metadata.identity;
    return {
      userId,
      orgId: orgId ?? '(personal)',
      sessionId,
      sandboxId: this.metadata.workspace?.sandboxId,
    };
  }

  private async terminalRequest(
    sandboxId: string,
    input: ControlPlaneTerminalInput
  ): Promise<ControlPlaneControlResult> {
    const peer = this.sandboxPeerFor(sandboxId);
    if (peer === null) {
      return {
        ok: false,
        error: { code: 'not_ready', message: 'Sandbox is not available', retryable: true },
      };
    }
    return peer.terminal(input);
  }

  private async previewTargetFor(
    sandboxId: string,
    scope: PreviewSandboxScope
  ): Promise<PreviewTargetResult> {
    const peer = this.sandboxPeerFor(sandboxId);
    if (peer === null) {
      return { status: 'not_running' };
    }
    return peer.previewTarget(scope);
  }

  private async currentWrapperId(): Promise<string | undefined> {
    const sandboxId = this.metadata?.workspace?.sandboxId;
    if (sandboxId === undefined) return undefined;
    const peer = this.sandboxPeerFor(sandboxId);
    if (peer === null) return undefined;
    return (await peer.getWrapperId()) ?? undefined;
  }

  private async captureWorktreeChanges(
    sandboxId: string,
    input: ControlPlaneWorktreeCaptureInput
  ): Promise<ControlPlaneControlResult> {
    const peer = this.sandboxPeerFor(sandboxId);
    if (peer === null) {
      // An absent Sandbox DO is "no information" (offline), not a failed
      // capture: `not_ready` keeps the previous snapshot and retries.
      return {
        ok: false,
        error: { code: 'not_ready', message: 'Sandbox is not available', retryable: true },
      };
    }
    return peer.worktreeCapture(input);
  }

  /**
   * Runs a Sync or Restack against the worktree's own sandbox.
   *
   * The target is derived from this session only: callers cannot name a sandbox
   * or directory. An idle sandbox is woken through the existing preparation
   * path (no synthetic turn); preparation is bounded so the caller learns
   * rather than waiting for the provider. The wrapper owns the active-turn and
   * directory locks and answers `refused`, so the DO never forces a rewrite
   * over a running turn.
   */
  async syncWorktreeBranch(
    input: WorktreeBranchOperationInput
  ): Promise<WorktreeBranchOperationResponse> {
    return this.runWorktreeBranchOperation('sync', input);
  }

  async restackWorktreeBranch(
    input: WorktreeBranchOperationInput
  ): Promise<WorktreeBranchOperationResponse> {
    return this.runWorktreeBranchOperation('restack', input);
  }

  private async runWorktreeBranchOperation(
    operation: 'sync' | 'restack',
    input: WorktreeBranchOperationInput
  ): Promise<WorktreeBranchOperationResponse> {
    await this.initialized;
    const metadata = this.metadata;
    const registration = this.registration;
    const worktreeId = metadata?.workspace?.worktreeId;
    const kiloSessionId = metadata?.auth.kiloSessionId;
    const directory = registration?.spec.directory;
    if (
      metadata === null ||
      registration === null ||
      worktreeId === undefined ||
      kiloSessionId === undefined ||
      directory === undefined ||
      metadata.identity.createdOnPlatform !== 'cloud-agent-web' ||
      metadata.workspace?.sandboxKind === 'shared' ||
      metadata.workspace?.sandboxRoute !== undefined
    ) {
      return {
        ok: false,
        code: 'not_a_worktree_session',
        message: 'Sync and Restack run only in a browser workspace session with its own sandbox',
        retryable: false,
      };
    }

    const baseBranch = input.baseBranch ?? metadata.repository?.baseBranch;
    const upstreamSha = input.upstreamSha ?? metadata.repository?.baseSha;

    const ready = await this.ensureReadyForBranchOperation();
    if (!ready.ok) {
      return { ok: false, code: 'sandbox_not_ready', message: ready.message, retryable: true };
    }

    const sandboxId = metadata.workspace?.sandboxId;
    if (sandboxId === undefined) {
      return {
        ok: false,
        code: 'sandbox_not_ready',
        message: 'Sandbox is not available',
        retryable: true,
      };
    }
    const peer = this.sandboxPeerFor(sandboxId);
    if (peer === null) {
      return {
        ok: false,
        code: 'sandbox_not_ready',
        message: 'Sandbox is not available',
        retryable: true,
      };
    }
    let result: ControlPlaneControlResult;
    try {
      result = await peer.worktreeGit({
        session: {
          sessionId: this.sessionId,
          kiloSessionId,
          directory,
        },
        payload: {
          operation,
          ...(baseBranch === undefined ? {} : { baseBranch }),
          ...(upstreamSha === undefined ? {} : { upstreamSha }),
        },
      });
    } catch (error) {
      // The wrapper may have completed a lease push before the reply was lost.
      // Surface the ambiguity; the Worker must not retry this mutation.
      return {
        ok: false,
        code: 'operation_outcome_unknown',
        message: error instanceof Error ? error.message : 'Worktree operation outcome is unknown',
        retryable: false,
      };
    }
    if (!result.ok) {
      return {
        ok: false,
        code:
          result.error.code === 'operation_outcome_unknown'
            ? 'operation_outcome_unknown'
            : 'operation_failed',
        message: result.error.message,
        retryable: result.error.retryable,
      };
    }
    const parsed = worktreeBranchOperationResultSchema.safeParse(result.result);
    if (!parsed.success) {
      logger
        .withFields({ sessionId: this.sessionId })
        .warn('Worktree branch operation returned an invalid result');
      return {
        ok: false,
        code: 'invalid_result',
        message: 'The sandbox returned an invalid branch operation result',
        retryable: false,
      };
    }
    const outcome = parsed.data;
    if (
      (outcome.status === 'changed' || outcome.status === 'unchanged') &&
      !(operation === 'restack' && outcome.operation === 'sync')
    ) {
      await this.persistWorktreeBranchOperation(outcome);
    }
    return { ok: true, result: outcome };
  }

  private async persistWorktreeBranchOperation(
    outcome: Extract<WorktreeBranchOperationResult, { status: 'changed' | 'unchanged' }>
  ): Promise<void> {
    await this.persistAdoptedBase(
      metadata =>
        nextRepositoryBase({
          current: {
            ...(metadata.repository?.baseBranch === undefined
              ? {}
              : { baseBranch: metadata.repository.baseBranch }),
            ...(metadata.repository?.baseSha === undefined
              ? {}
              : { baseSha: metadata.repository.baseSha }),
          },
          result: { baseBranch: outcome.baseBranch, baseSha: outcome.baseSha },
        }),
      outcome.branch
    );
  }

  /**
   * Internal metadata-only adoption for a sibling session that shares the
   * worktree. It never wakes the sandbox or creates a turn: the next capture
   * reads the updated grouped metadata, so a sibling cannot overwrite the
   * shared Changes snapshot with its old base.
   */
  async adoptWorktreeBase(input: AdoptWorktreeBaseRequest): Promise<AdoptWorktreeBaseResponse> {
    await this.initialized;
    if (!matchesExpectedWorktree(this.metadata, input.expectedWorktreeId)) {
      return {
        ok: false,
        code: 'worktree_mismatch',
        message: 'This session does not belong to the expected worktree',
      };
    }
    const persisted = await this.persistAdoptedBase({
      baseBranch: input.baseBranch,
      baseSha: input.baseSha,
    });
    return persisted
      ? { ok: true }
      : {
          ok: false,
          code: 'invalid_metadata',
          message: 'Adopted base did not produce valid session metadata',
        };
  }

  /**
   * Writes a base + effective prompt + route spec through the queue. Callers
   * may pass a resolver to derive the base from the metadata snapshot inside
   * the queued callback, so fallbacks do not reintroduce a stale base. A null
   * result keeps the current value upstream in `nextRepositoryBase`.
   */
  private async persistAdoptedBase(
    resolveNextBase:
      | { baseBranch?: string; baseSha?: string }
      | ((metadata: SessionMetadata) => { baseBranch?: string; baseSha?: string }),
    fallbackBranch?: string
  ): Promise<boolean> {
    return this.enqueue('persistAdoptedBase', async () => {
      const metadata = this.metadata;
      if (metadata?.repository === undefined) return false;
      const nextBase =
        typeof resolveNextBase === 'function' ? resolveNextBase(metadata) : resolveNextBase;
      const next = withRepositoryBase(metadata, nextBase, fallbackBranch);
      const validated = CurrentSessionMetadataSchema.safeParse(next);
      if (!validated.success) {
        logger
          .withFields({ sessionId: this.sessionId })
          .warn('Worktree base adoption produced invalid session metadata');
        return false;
      }
      const nextMetadata = validated.data;
      const metadataChanged = next !== metadata;
      let nextRegistration: ControlPlaneSessionRegistration | null = null;
      if (this.registration !== null) {
        const spec = {
          ...this.registration.spec,
          ...(nextMetadata.repository?.baseBranch === undefined
            ? {}
            : { baseBranch: nextMetadata.repository.baseBranch }),
          ...(nextMetadata.repository?.baseSha === undefined
            ? {}
            : { baseSha: nextMetadata.repository.baseSha }),
        };
        if (
          spec.baseBranch !== this.registration.spec.baseBranch ||
          spec.baseSha !== this.registration.spec.baseSha
        ) {
          nextRegistration = { ...this.registration, spec };
        }
      }
      if (!metadataChanged && nextRegistration === null) return true;
      const writes: Record<string, unknown> = {};
      if (metadataChanged) {
        writes[SESSION_METADATA_KEY] = serializeSessionMetadata(nextMetadata);
      }
      if (nextRegistration !== null) {
        writes[REGISTRATION_KEY] = nextRegistration;
      }
      await this.ctx.storage.put(writes);
      if (metadataChanged) this.metadata = nextMetadata;
      if (nextRegistration !== null) this.registration = nextRegistration;
      return true;
    });
  }

  /** Wakes an idle sandbox through the ordinary preparation path. */
  private async ensureReadyForBranchOperation(): Promise<
    { ok: true } | { ok: false; message: string }
  > {
    const prepared = await this.prepareSandbox();
    if (prepared !== null) {
      await this.applyView(prepared, this.transportPass());
      if (prepared.state === 'ready') return { ok: true };
      if (prepared.state === 'failed') return { ok: false, message: prepared.reason };
    }
    const deadline = Date.now() + WORKTREE_GIT_PREPARE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.route.state === 'ready') return { ok: true };
      const failed = this.branchOperationRouteFailure();
      if (failed !== undefined) return { ok: false, message: failed };
      const peer = this.sandboxPeer();
      if (peer !== null) {
        try {
          const status = await peer.status({ sessionId: this.sessionId });
          if (status.view.state !== 'preparing') {
            await this.applyView(status.view, this.transportPass());
          }
        } catch {
          // A transient Sandbox RPC failure is retried within the bound.
        }
        if (this.routeIsReady()) return { ok: true };
        const afterPoll = this.branchOperationRouteFailure();
        if (afterPoll !== undefined) return { ok: false, message: afterPoll };
      }
      await new Promise(resolve => setTimeout(resolve, WORKTREE_GIT_PREPARE_POLL_MS));
    }
    return {
      ok: false,
      message: 'Sandbox preparation did not finish within 90 seconds',
    };
  }

  private branchOperationRouteFailure(): string | undefined {
    const route = this.route;
    return route.state === 'failed' ? route.reason : undefined;
  }

  private routeIsReady(): boolean {
    return this.route.state === 'ready';
  }

  private async initializeStorage(): Promise<void> {
    const generation = await this.ctx.storage.get<unknown>(CONTROL_PLANE_STORAGE_GENERATION_KEY);
    if (storageRequiresGenerationWipe(generation)) {
      // Old-plane or first-access instance: wipe before anything reads it, then
      // write the generation so this is one-time (Contracts, "Storage cutover").
      await this.ctx.storage.deleteAll();
      this.reportOutbox.invalidate();
      this.messageCallbacks.invalidate();
      await this.ctx.storage.put(
        CONTROL_PLANE_STORAGE_GENERATION_KEY,
        CONTROL_PLANE_STORAGE_GENERATION
      );
      await migrate(this.db, migrations);
      this.botRuntime.invalidate();
      return;
    }
    await migrate(this.db, migrations);
    const raw = await this.ctx.storage.get<unknown>(REGISTRATION_KEY);
    const parsed = parseStoredControlPlaneSessionRegistration(raw);
    this.registration = parsed.success ? parsed.data : null;
    const rawMetadata = await this.ctx.storage.get<unknown>(SESSION_METADATA_KEY);
    if (rawMetadata === undefined) {
      this.metadata = null;
    } else {
      try {
        this.metadata = parseSessionMetadata(rawMetadata);
      } catch {
        this.metadata = null;
      }
    }
    const storedAuthorization = RuntimeAuthorizationSchema.safeParse(
      await this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY)
    );
    this.runtimeAuthorization = storedAuthorization.success ? storedAuthorization.data : undefined;
    const pending = pendingInteractionsSchema.safeParse(
      await this.ctx.storage.get<unknown>(PENDING_INTERACTIONS_KEY)
    );
    this.pendingInteractions = pending.success ? pending.data : undefined;
    const commands = await this.ctx.storage.get<CommandsAvailableData>(AVAILABLE_COMMANDS_KEY);
    this.availableCommands = commands?.commands ? commands : { commands: [] };
    const rootStatus = rootStatusSchema.safeParse(await this.ctx.storage.get(ROOT_STATUS_KEY));
    this.rootStatus = rootStatus.success ? rootStatus.data : undefined;
    const stop = workspaceStopStateSchema.safeParse(
      await this.ctx.storage.get<unknown>(WORKSPACE_STOP_STATE_KEY)
    );
    this.workspaceStop = stop.success ? stop.data : { epoch: 0, at: 0, attempts: [] };
    this.messages = await this.loadMessages();
    this.route = await this.loadRoute();
    this.transportRecovery = parseTransportRecovery(
      await this.ctx.storage.get<unknown>(TRANSPORT_RECOVERY_KEY),
      this.sessionTimers()
    );
    const parsedLocator = parseWipeLocator(
      await this.ctx.storage.get<unknown>(WIPE_LOCATOR_KEY),
      Date.now()
    );
    if (parsedLocator.locator === null) {
      this.wipeLocator = null;
    } else if (parsedLocator.expired) {
      // The handle lease passed: lazily drop the tombstone.
      await this.ctx.storage.delete(WIPE_LOCATOR_KEY);
      this.wipeLocator = null;
    } else {
      this.wipeLocator = parsedLocator.locator;
    }
    await this.scheduleOversizedLogPrune();
  }

  async assertRegisteredSidebarParent(admission: string): Promise<void> {
    await this.initialized;
    await replaySidebarParent(
      this.env,
      this.ctx,
      admission,
      this.metadata,
      this.runtimeAuthorization,
      await this.ctx.storage.get('uts_sidebar_parent')
    );
  }

  /**
   * Worker-facing create RPC (spec §5, plan B4). Stores grouped metadata and the
   * registration derived from it (the Worker selected the sandbox), then admits
   * the initial turn through the normal send path. A repeat with the same
   * identity/repository/sandbox/message replays the send (M3); any other change
   * is rejected. Worktree siblings use `registerSessionFromMetadata`.
   */
  async createSessionWithInitialAdmission(
    input: ControlPlaneSessionCreateInput,
    utsPrepareBearer?: string,
    sidebarAdmission?: string,
    traceContext?: CallbackQueueTraceContext
  ): Promise<ControlPlaneSessionCreateResult> {
    await this.initialized;
    const parsed = controlPlaneSessionCreateInputSchema.safeParse(input);
    if (!parsed.success) return createFailure('BAD_REQUEST', 'Invalid session create input');
    const { metadata, message, sandboxSelection, runtimeAuthorizationSeal } = parsed.data;
    if (utsPrepareBearer !== undefined && runtimeAuthorizationSeal !== undefined)
      return createFailure('BAD_REQUEST', 'Conflicting runtime credentials');

    if (this.metadata !== null && this.registration !== null) {
      const existingUts = await this.readUtsRuntimeDelegation();
      if (
        (existingUts !== undefined) !== (utsPrepareBearer !== undefined) ||
        existingUts?.revoked
      ) {
        return createFailure('BAD_REQUEST', 'Registration credential does not match the session');
      }
      // A bot session is registered and driven only through the split registration.
      if (this.metadata.auth.botRuntime || metadata.auth.botRuntime) {
        return createFailure('BAD_REQUEST', 'Bot runtime reservation denied');
      }
      if (!this.matchesExistingRegistration(metadata, message.messageId, sandboxSelection)) {
        return createFailure(
          'BAD_REQUEST',
          'Registration does not match the existing session intent'
        );
      }
      if (this.hasFactoryGrant()) {
        const replay = await this.unsealAuthorization(runtimeAuthorizationSeal, metadata);
        if (replay.type === 'failure') return replay.failure;
      }
      if (sidebarAdmission !== undefined) {
        await this.assertRegisteredSidebarParent(sidebarAdmission);
      }
      const sent = await this.send(message, traceContext);
      // A replay carries the stored initial message id, so the queued bound
      // cannot refuse it; if it somehow did, fail as a transport error the
      // caller retries rather than inventing a create failure code.
      if (sent.type === 'queue-full') throw new Error('Pending message queue is full');
      return sent.type === 'session-not-found'
        ? createFailure('NOT_FOUND', 'Session not found')
        : this.admissionAck(message.messageId);
    }

    const storedMetadata = withInitialMessageId(metadata, message.messageId);
    // Low: validate before storing so `initialMessage.id` cannot bypass its
    // pattern after eviction and `getMetadata()` can never return null silently.
    const validated = CurrentSessionMetadataSchema.safeParse(storedMetadata);
    if (!validated.success) return createFailure('BAD_REQUEST', 'Invalid session metadata');
    let registration: ControlPlaneSessionRegistration;
    try {
      registration = buildControlPlaneSessionRegistration(
        validated.data,
        sandboxSelection,
        await openRegistrationMcpServers(validated.data, this.envelopeKeys()),
        {
          containmentEnabled: true,
          workerUrl: this.env.WORKER_URL,
          utsRuntime: utsPrepareBearer !== undefined,
        }
      );
    } catch (error) {
      // A transient Cloud KMS failure is retryable, not a bad request.
      if (error instanceof GcpKmsTransientError) throw error;
      return createFailure('BAD_REQUEST', errorMessage(error));
    }
    const sealed = await this.unsealAuthorization(runtimeAuthorizationSeal, validated.data);
    if (sealed.type === 'failure') return sealed.failure;
    const sidebarParent = await acceptSidebarParent(
      this.env,
      this.ctx,
      sidebarAdmission,
      validated.data,
      sealed.authorization
    );

    const registrationFailure = await this.enqueue(
      'createSessionWithInitialAdmission',
      async () => {
        if (this.isRetiredRegistration(validated.data))
          return createFailure('NOT_FOUND', 'Session was deleted');
        if (utsPrepareBearer !== undefined) {
          const registered = await this.registerUtsRuntime(
            validated.data,
            registration,
            utsPrepareBearer,
            sandboxSelection,
            message.messageId
          );
          return registered ? null : createFailure('BAD_REQUEST', 'Runtime delegation refused');
        }
        if (this.metadata !== null && this.registration !== null) {
          if (this.metadata.auth.botRuntime || metadata.auth.botRuntime) {
            return createFailure('BAD_REQUEST', 'Bot runtime reservation denied');
          }
          if (this.matchesExistingRegistration(metadata, message.messageId, sandboxSelection)) {
            // A replay also retries a precreate the first registration could not finish.
            this.announceHostedSession();
            return null;
          }
          return createFailure(
            'BAD_REQUEST',
            'Registration does not match the existing session intent'
          );
        }
        // A bot registers only through the split registration, which publishes its Session Ingest
        // ownership first; this create refuses it before it stores or sends anything.
        const botRefusal = await this.botRegistrationRefusal(
          validated.data,
          runtimeAuthorizationSeal !== undefined,
          false
        );
        if (botRefusal !== null) return botRefusal;
        if (validated.data.clone === undefined) markHistoryHydrated(this.ctx.storage);
        this.ctx.storage.kv.delete(DELETE_GENERATION_KEY);
        const hostedRoot = validated.data.parentCloudAgentSessionId === undefined;
        // Arm the recovery before the durable commit: an eviction after the write must still find
        // the pending precreate. The pending flag and its recovery deadline share that one atomic
        // write.
        const hostedPrecreateFields = await this.prepareHostedPrecreateRegistration(hostedRoot);
        await this.ctx.storage.put({
          [REGISTRATION_KEY]: registration,
          [SESSION_METADATA_KEY]: serializeSessionMetadata(validated.data),
          ...(sidebarParent === undefined ? {} : { uts_sidebar_parent: sidebarParent }),
          ...(sealed.authorization === undefined
            ? {}
            : { [RUNTIME_AUTHORIZATION_KEY]: sealed.authorization }),
          ...hostedPrecreateFields,
        });
        this.registration = registration;
        this.metadata = validated.data;
        this.runtimeAuthorization = sealed.authorization;
        this.announceHostedSession();
        return null;
      }
    );
    if (registrationFailure !== null) return registrationFailure;

    const sent = await this.send(message, traceContext);
    // A fresh session has an empty queue, so the bound cannot refuse its first
    // message; a refusal is a transport error the caller retries, not a create
    // failure code.
    if (sent.type === 'queue-full') throw new Error('Pending message queue is full');
    if (sent.type !== 'ok') {
      return createFailure('INTERNAL', 'Session registration failed');
    }
    return this.admissionAck(message.messageId);
  }

  /**
   * The bot invariant every first registration keeps, checked in its queue turn before it commits.
   * A session holding a stored bot reservation registers only as that bot: the flag, the matching
   * reservation and live lease, the lease's token and no user seal. A bot registration needs that
   * reservation. So the flag Stop and Delete read agrees with the stored authority handles read.
   * Only the split registration, which publishes the bot's Session Ingest ownership, may register
   * a bot at all. Later metadata writes carry the registered auth forward unchanged.
   */
  private async botRegistrationRefusal(
    metadata: SessionMetadata,
    userSealed: boolean,
    botRegistration: boolean
  ): Promise<ReturnType<typeof createFailure> | null> {
    if (metadata.auth.botRuntime && !botRegistration) {
      return createFailure('BAD_REQUEST', 'Bot runtime reservation denied');
    }
    if (!metadata.auth.botRuntime) {
      return (await this.botRuntime.hasReservation())
        ? createFailure('BAD_REQUEST', 'Bot runtime reservation denied')
        : null;
    }
    const bot = await this.botRuntime.read();
    const now = Date.now() / 1000;
    return !bot ||
      userSealed ||
      metadata.identity.sessionId !== this.sessionId ||
      bot.reservation.binding.subject !== metadata.identity.userId ||
      bot.reservation.binding.organizationId !== (metadata.identity.orgId ?? null) ||
      bot.reservation.kiloSessionId !== metadata.auth.kiloSessionId ||
      bot.reservation.initialMessageId !== metadata.initialMessage?.id ||
      bot.reservation.deadline <= now ||
      bot.lease.state !== 'active' ||
      bot.lease.expiresAt <= now ||
      bot.lease.token !== metadata.auth.kilocodeToken
      ? createFailure('BAD_REQUEST', 'Bot runtime reservation denied')
      : null;
  }

  async reserveBotRuntime(reservation: BotReservation, launchToken: string) {
    await this.initialized;
    return this.enqueue('reserveBotRuntime', () =>
      this.botRuntime.reserve(reservation, launchToken, this.metadata !== null)
    );
  }

  async hasBotReservation(): Promise<boolean> {
    await this.initialized;
    return this.enqueue('hasBotReservation', () => this.botRuntime.hasReservation());
  }

  async admitDiscordRunStream(initialMessageId: string, binding: BotGrantBinding): Promise<string> {
    await this.initialized;
    return this.enqueue('admitDiscordRunStream', async () => {
      const bot = await this.botRuntime.read();
      if (
        !this.metadata?.auth.botRuntime ||
        !bot ||
        bot.lease.state !== 'active' ||
        !('purpose' in bot.reservation.binding) ||
        bot.reservation.binding.purpose !== 'discord-bot' ||
        !sameBotGrant(bot.reservation.binding, binding) ||
        bot.reservation.initialMessageId !== initialMessageId ||
        this.metadata.initialMessage?.id !== initialMessageId ||
        bot.reservation.kiloSessionId !== this.metadata.auth.kiloSessionId ||
        bot.reservation.deadline <= Date.now() / 1000
      )
        throw botGrantDenied();
      return registerDiscordRunStream(this.env, bot.reservation);
    });
  }

  async isDiscordRunStreamLive(
    kiloSessionId: string,
    organizationId: string | null
  ): Promise<boolean> {
    await this.initialized;
    const bot = await this.botRuntime.read();
    return (
      !!this.metadata?.auth.botRuntime &&
      bot !== null &&
      bot.lease.state === 'active' &&
      'purpose' in bot.reservation.binding &&
      bot.reservation.binding.purpose === 'discord-bot' &&
      bot.reservation.kiloSessionId === kiloSessionId &&
      this.metadata.auth.kiloSessionId === kiloSessionId &&
      bot.reservation.binding.organizationId === organizationId &&
      bot.reservation.deadline > Date.now() / 1000
    );
  }

  async checkBotRuntime(
    binding: BotGrantBinding
  ): Promise<{ live: boolean; metadata: SessionMetadata | null }> {
    await this.initialized;
    if (
      !this.metadata ||
      !this.metadata.auth.botRuntime ||
      !(await this.botRuntime.matches(binding))
    )
      return { live: false, metadata: this.metadataSnapshot() };
    try {
      const live = typeof (await this.botRuntime.getToken()) === 'string';
      return { live, metadata: this.metadataSnapshot() };
    } catch (error) {
      if (
        error instanceof RuntimeAuthorizationExpiredError ||
        error instanceof RuntimeAuthorizationRevokedError
      )
        return { live: false, metadata: this.metadataSnapshot() };
      throw error;
    }
  }

  private async runtimeProxyBacking(): Promise<RuntimeProxyBacking | null> {
    if (await this.isReservedBot()) {
      const bot = await this.botRuntime.read();
      return (
        bot && {
          id: bot.lease.delegationId,
          resourceId: this.sessionId,
          userId: bot.reservation.binding.subject,
          state: bot.lease.state,
          delegationExpiresAt: new Date(bot.reservation.deadline * 1000).toISOString(),
        }
      );
    }
    const parsed = RuntimeAuthorizationSchema.safeParse(
      await this.ctx.storage.get(RUNTIME_AUTHORIZATION_KEY)
    );
    return parsed.success ? parsed.data : null;
  }

  /**
   * Sibling register RPC (H3): the DO builds the registration from grouped
   * metadata so no caller has to. No message is admitted.
   */
  async registerSessionFromMetadata(
    input: ControlPlaneSessionRegisterInput,
    botOwnership?: CreateSessionForCloudAgentParams,
    utsPrepareBearer?: string,
    sidebarAdmission?: string
  ): Promise<ControlPlaneSessionRegisterResult> {
    await this.initialized;
    const parsed = controlPlaneSessionRegisterInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ...createFailure('BAD_REQUEST', 'Invalid session register input'),
        rejectionReason: 'invalid_input',
      };
    }
    return this.enqueue('registerSessionFromMetadata', () =>
      this.registerSplitSession(parsed.data, botOwnership, utsPrepareBearer, sidebarAdmission)
    );
  }

  private async registerSplitSession(
    {
      metadata,
      sandboxSelection,
      runtimeAuthorizationSeal,
      initialCommands,
    }: ControlPlaneSessionRegisterInput,
    botOwnership?: CreateSessionForCloudAgentParams,
    utsPrepareBearer?: string,
    sidebarAdmission?: string
  ): Promise<ControlPlaneSessionRegisterResult> {
    // N3: a repeated register (for example a native retry replay carrying the
    // seal) must not touch the seal again. Match the stored intent and replay
    // success before unsealing; a different intent is rejected.
    if (this.metadata !== null && this.registration !== null) {
      const existingUts = await this.readUtsRuntimeDelegation();
      if (
        (existingUts !== undefined) !== (utsPrepareBearer !== undefined) ||
        existingUts?.revoked
      ) {
        return {
          ...createFailure('BAD_REQUEST', 'Registration credential does not match the session'),
          rejectionReason: 'authorization_invalid',
        };
      }
      if (metadata.auth.botRuntime && !(await this.botRuntime.read())) {
        return {
          ...createFailure('BAD_REQUEST', 'Bot runtime reservation denied'),
          rejectionReason: 'invalid_input',
        };
      }
      // Auth can renew or be issued per attempt; lifecycle uses Date.now() on each build.
      // tryUpdate owns callback changes. Rebuilds refilter profile.builtinAgents and can replace
      // credentials ignored by profileCreateIntent. The keyed ledger owns profile intent.
      // Base adoption rewrites the base (ignored by repositoryFingerprint) and the stacked line.
      // The authorization seal and initialCommands catalog are per-attempt values.
      const sortedJson = (value: unknown) =>
        JSON.stringify(value, (_key, entry: unknown) =>
          entry !== null && typeof entry === 'object' && !Array.isArray(entry)
            ? Object.fromEntries(
                Object.keys(entry)
                  .sort()
                  .map(key => [key, Reflect.get(entry, key)])
              )
            : entry
        );
      const selectionIntent = ({
        containment: _containment,
        ...selection
      }: ControlPlaneSandboxSelection) => sortedJson(selection);
      const storedSelection = this.registration.sandboxSelection;
      const sameSelection =
        storedSelection === undefined
          ? getSandboxProviderBinding(this.metadata).kind === sandboxSelection.provider
          : selectionIntent(storedSelection) === selectionIntent(sandboxSelection);
      const storedAgent = this.metadata.agent;
      const incomingAgent = metadata.agent;
      const storedEnvironment = this.registration.environment ?? this.metadata.environment;
      if (
        this.metadata.auth.botRuntime !== metadata.auth.botRuntime ||
        (metadata.auth.botRuntime &&
          this.metadata.auth.kiloSessionId !== metadata.auth.kiloSessionId) ||
        !this.matchesExistingRegistration(
          metadata,
          metadata.initialMessage?.id,
          sandboxSelection
        ) ||
        sortedJson(this.metadata.initialMessage) !== sortedJson(metadata.initialMessage) ||
        storedAgent?.mode !== incomingAgent?.mode ||
        storedAgent?.model !== incomingAgent?.model ||
        storedAgent?.variant !== incomingAgent?.variant ||
        withStackedWorkspaceInstruction(storedAgent?.appendSystemPrompt, undefined, '') !==
          withStackedWorkspaceInstruction(incomingAgent?.appendSystemPrompt, undefined, '') ||
        sortedJson(this.metadata.finalization) !== sortedJson(metadata.finalization) ||
        JSON.stringify(storedEnvironment) !== JSON.stringify(metadata.environment) ||
        !sameSelection
      ) {
        return {
          ...createFailure(
            'BAD_REQUEST',
            'Registration does not match the existing session intent'
          ),
          rejectionReason: 'intent_mismatch',
        };
      }
      if (this.hasFactoryGrant()) {
        const replay = await this.unsealAuthorization(runtimeAuthorizationSeal, metadata);
        if (replay.type === 'failure') {
          return {
            ...replay.failure,
            rejectionReason: replay.rejectionReason,
            secretFailure: replay.secretFailure,
          };
        }
      }
      if (sidebarAdmission !== undefined) {
        await this.assertRegisteredSidebarParent(sidebarAdmission);
      }
      // A sibling registration replay retries a precreate the first attempt could not finish.
      this.announceHostedSession();
      return { success: true };
    }
    let registration: ControlPlaneSessionRegistration;
    try {
      registration = buildControlPlaneSessionRegistration(
        metadata,
        sandboxSelection,
        await openRegistrationMcpServers(metadata, this.envelopeKeys()),
        {
          containmentEnabled: true,
          workerUrl: this.env.WORKER_URL,
          utsRuntime: utsPrepareBearer !== undefined,
        }
      );
    } catch (error) {
      // A transient Cloud KMS failure is retryable, not a bad request.
      if (error instanceof GcpKmsTransientError) throw error;
      return {
        ...createFailure('BAD_REQUEST', errorMessage(error)),
        rejectionReason: registrationBuilderRejectionReason(error),
      };
    }
    const sealed = await this.unsealAuthorization(runtimeAuthorizationSeal, metadata);
    if (sealed.type === 'failure') {
      return {
        ...sealed.failure,
        rejectionReason: sealed.rejectionReason,
        ...(sealed.secretFailure === undefined ? {} : { secretFailure: sealed.secretFailure }),
      };
    }
    if (this.isRetiredRegistration(metadata)) {
      return {
        ...createFailure('NOT_FOUND', 'Session was deleted'),
        rejectionReason: 'intent_mismatch',
      };
    }
    const serialized = serializeSessionMetadata(metadata);
    const botRefusal = await this.botRegistrationRefusal(
      metadata,
      runtimeAuthorizationSeal !== undefined,
      true
    );
    if (botRefusal !== null) return { ...botRefusal, rejectionReason: 'intent_mismatch' };
    if (metadata.auth.botRuntime) {
      const ownership = createSessionForCloudAgentSchema.safeParse(botOwnership);
      if (
        !ownership.success ||
        ownership.data.sessionId !== metadata.auth.kiloSessionId ||
        ownership.data.kiloUserId !== metadata.identity.userId ||
        ownership.data.organizationId !== metadata.identity.orgId ||
        ownership.data.cloudAgentSessionId !== this.sessionId ||
        ownership.data.cloneFromKiloSessionId !== undefined ||
        ownership.data.cloudAgentWorktreeId !== undefined
      ) {
        return {
          ...createFailure('BAD_REQUEST', 'Invalid bot session ownership'),
          rejectionReason: 'intent_mismatch',
        };
      }
      // The queue turn is the only place this session's ownership is
      // published, so concurrent registrations cannot publish it twice.
      const outcome = await sessionIngest(this.env, this.ctx).createSessionForCloudAgent(
        ownership.data
      );
      if (outcome.status !== 'ready') {
        return {
          ...createFailure('BAD_REQUEST', 'Bot session ownership was not accepted'),
          rejectionReason: 'intent_mismatch',
        };
      }
    }
    const sidebarParent = await acceptSidebarParent(
      this.env,
      this.ctx,
      sidebarAdmission,
      metadata,
      sealed.authorization
    );
    // Finish seeding before metadata can make a registration retry return success.
    if (initialCommands !== undefined) await this.cacheAvailableCommands(initialCommands);
    if (metadata.clone === undefined) markHistoryHydrated(this.ctx.storage);
    if (utsPrepareBearer !== undefined) {
      const registered =
        runtimeAuthorizationSeal === undefined &&
        (await this.registerUtsRuntime(metadata, registration, utsPrepareBearer, sandboxSelection));
      return registered
        ? { success: true }
        : {
            ...createFailure('BAD_REQUEST', 'Runtime delegation refused'),
            rejectionReason: 'authorization_invalid',
          };
    }
    this.ctx.storage.kv.delete(DELETE_GENERATION_KEY);
    const hostedRoot = metadata.parentCloudAgentSessionId === undefined;
    const hostedPrecreateFields = await this.prepareHostedPrecreateRegistration(hostedRoot);
    await this.ctx.storage.put({
      [REGISTRATION_KEY]: registration,
      [SESSION_METADATA_KEY]: serialized,
      ...(sidebarParent === undefined ? {} : { uts_sidebar_parent: sidebarParent }),
      ...(sealed.authorization === undefined
        ? {}
        : { [RUNTIME_AUTHORIZATION_KEY]: sealed.authorization }),
      ...hostedPrecreateFields,
    });
    this.registration = registration;
    this.metadata = metadata;
    this.runtimeAuthorization = sealed.authorization;
    this.announceHostedSession();
    return { success: true };
  }

  private utsInference: { authorizationId: string; token: string; usableUntil: number } | undefined;
  private utsRenewal: { authorizationId: string; promise: Promise<string | null> } | undefined;

  private async readUtsInferenceToken(custody: RuntimeDelegationCustody): Promise<string | null> {
    const now = Date.now();
    const cached = this.utsInference;
    if (cached?.authorizationId === custody.proxyAuthorizationId && cached.usableUntil > now) {
      return cached.token;
    }
    if (this.utsRenewal?.authorizationId === custody.proxyAuthorizationId) {
      return this.utsRenewal.promise;
    }
    const renewal = {
      authorizationId: custody.proxyAuthorizationId,
      promise: this.renewUtsInferenceToken(custody, now),
    };
    this.utsRenewal = renewal;
    this.ctx.waitUntil(renewal.promise.catch(() => undefined));
    try {
      return await renewal.promise;
    } finally {
      if (this.utsRenewal === renewal) this.utsRenewal = undefined;
    }
  }

  private async renewUtsInferenceToken(
    custody: RuntimeDelegationCustody,
    now: number
  ): Promise<string | null> {
    const issued = await renewRuntimeDelegation(
      runtimeDelegationCall(this.env, 'lifecycle', promise => this.ctx.waitUntil(promise)),
      {
        delegationId: custody.delegation_id,
        signal: runtimeDelegationSignal(),
      }
    );
    if (issued.status === 'refused') {
      if (issued.reason === 'invalid_grant') return null;
      throw new Error('Runtime inference renewal unavailable');
    }
    const current = await this.readUtsRuntimeDelegation();
    if (
      current?.proxyAuthorizationId !== custody.proxyAuthorizationId ||
      current.revoked ||
      !delegationMatchesMetadata(current, this.metadata)
    )
      return null;
    const usableUntil = Math.min(
      now + 5_000,
      now + issued.expiresInSeconds * 1000,
      custody.deadlineSeconds * 1000
    );
    if (usableUntil <= Date.now()) return null;
    this.utsInference = {
      authorizationId: custody.proxyAuthorizationId,
      token: issued.accessToken,
      usableUntil,
    };
    return issued.accessToken;
  }

  private async readUtsRuntimeDelegation(): Promise<RuntimeDelegationCustody | undefined> {
    const parsed = runtimeDelegationCustodySchema.safeParse(
      await this.ctx.storage.get(RUNTIME_DELEGATION_KEY)
    );
    return parsed.success ? parsed.data : undefined;
  }

  private async registerUtsRuntime(
    metadata: SessionMetadata,
    registration: ControlPlaneSessionRegistration,
    bearer: string,
    sandboxSelection: Parameters<typeof buildControlPlaneSessionRegistration>[1],
    messageId?: string
  ): Promise<boolean> {
    if (this.metadata !== null || this.registration !== null) {
      const existing = await this.readUtsRuntimeDelegation();
      return (
        existing !== undefined &&
        !existing.revoked &&
        this.matchesExistingRegistration(metadata, messageId, sandboxSelection)
      );
    }
    const identity = runtimeDelegationIdentity(metadata);
    if (!identity || metadata.auth.kilocodeToken || metadata.allowSubagentSessions) return false;
    const call = runtimeDelegationCall(this.env, 'exchange', promise =>
      this.ctx.waitUntil(promise)
    );
    const pending = await this.ctx.storage.get(RUNTIME_DELEGATION_KEY);
    if (pending !== undefined) {
      const abandoned = runtimeDelegationCustodySchema.safeParse(pending);
      if (abandoned.success && delegationMatchesMetadata(abandoned.data, metadata)) {
        await this.revokeUtsRuntimeDelegation(abandoned.data);
        return false;
      }
    }
    const reserved = runtimeDelegationReservationSchema.safeParse(pending);
    if (
      pending !== undefined &&
      (!reserved.success || !delegationMatchesMetadata(reserved.data, metadata))
    ) {
      throw new Error('Runtime delegation exchange outcome unavailable');
    }
    const deadlineSeconds = reserved.success
      ? reserved.data.deadlineSeconds
      : runtimeDelegationDeadlineSeconds(this.env);
    if (deadlineSeconds * 1000 <= Date.now()) return false;
    // Uncertain outcomes are never exchanged again within the original issuer lease.
    if (reserved.success && !reserved.data.retryable)
      throw new Error('Runtime delegation exchange outcome unavailable');
    const reservation = { ...identity, deadlineSeconds };
    await this.ctx.storage.put(RUNTIME_DELEGATION_KEY, reservation);
    const issued = await createRuntimeDelegation(call, {
      subjectToken: bearer,
      deadlineSeconds,
      signal: runtimeDelegationSignal(),
    });
    if (issued.status === 'refused') {
      if (issued.reason !== 'unavailable' && issued.reason !== 'invalid_response') {
        await this.ctx.storage.put(RUNTIME_DELEGATION_KEY, { ...reservation, retryable: true });
      }
      if (issued.reason === 'invalid_grant') return false;
      logger.withFields({ reason: issued.reason }).warn('Runtime delegation exchange refused');
      throw new Error('Runtime delegation exchange unavailable');
    }
    if (issued.delegationId === undefined)
      throw new Error('Runtime delegation exchange unavailable');
    const custody = runtimeDelegationCustodySchema.parse({
      ...reservation,
      delegation_id: issued.delegationId,
      proxyAuthorizationId: crypto.randomUUID(),
    });
    try {
      await this.ctx.storage.put(RUNTIME_DELEGATION_KEY, { ...custody, revoked: true });
      if (deadlineSeconds * 1000 <= Date.now())
        throw new Error('Runtime delegation deadline elapsed');
      metadata = {
        ...metadata,
        auth: { ...metadata.auth, runtimeCredentialKind: 'uts-inference' },
      };
      if (metadata.clone === undefined) markHistoryHydrated(this.ctx.storage);
      this.ctx.storage.kv.delete(DELETE_GENERATION_KEY);
      const hostedRoot = metadata.parentCloudAgentSessionId === undefined;
      const hostedPrecreateFields = await this.prepareHostedPrecreateRegistration(hostedRoot);
      await this.ctx.storage.put({
        [RUNTIME_DELEGATION_KEY]: custody,
        [REGISTRATION_KEY]: registration,
        [SESSION_METADATA_KEY]: serializeSessionMetadata(metadata),
        ...hostedPrecreateFields,
      });
    } catch (error) {
      await this.revokeUtsRuntimeDelegation({ ...custody, revoked: true });
      throw error;
    }
    this.registration = registration;
    this.metadata = metadata;
    this.announceHostedSession();
    return true;
  }

  private hasFactoryGrant(): boolean {
    return (
      this.metadata?.auth.factoryGrantId !== undefined ||
      this.runtimeAuthorization?.bindings.factoryGrantId !== undefined
    );
  }

  private storedFactoryAuthorization() {
    const authorization = RuntimeAuthorizationSchema.safeParse(
      this.ctx.storage.kv.get(RUNTIME_AUTHORIZATION_KEY)
    );
    return authorization.success &&
      authorization.data.state === 'active' &&
      authorization.data.resourceId === this.sessionId &&
      this.metadata &&
      matchesFactoryGrant(this.metadata, authorization.data)
      ? authorization.data
      : undefined;
  }

  private async currentFactoryGrant() {
    const authorization = this.storedFactoryAuthorization();
    const source = this.registration?.credentials;
    if (
      !authorization ||
      source?.repository?.type !== 'github' ||
      source.repository.token !== undefined ||
      source.repository.allowUserAuthorization ||
      source.additionalHostedGitHubRepositories !== undefined ||
      source.allowSubagentSessions ||
      this.metadata?.repository?.type !== 'github' ||
      source.repository.repo.toLowerCase() !== this.metadata.repository.repo.toLowerCase() ||
      source.userId !== this.metadata.identity.userId ||
      source.orgId !== this.metadata.identity.orgId ||
      this.registration?.sandboxId !== this.metadata.workspace?.sandboxId
    )
      return 'denied';
    const result = await checkFactoryGrant(this.env, this.ctx, this.metadata, authorization);
    // A credential read can overlap a renewal or wipe while UTS answers.
    return this.storedFactoryAuthorization()?.id === authorization.id ? result : 'denied';
  }

  private metadataSnapshot(): SessionMetadata | null {
    if (this.metadata && this.hasFactoryGrant()) {
      const { kiloSessionId, factoryGrantId } = this.metadata.auth;
      return { ...this.metadata, auth: { kiloSessionId, factoryGrantId } };
    }
    return this.metadata;
  }

  /** Grouped metadata for the worktree and management handlers (H3). */
  async getMetadata(): Promise<SessionMetadata | null> {
    await this.initialized;
    return this.metadataSnapshot();
  }

  async getAvailableCommands(): Promise<CommandsAvailableData> {
    await this.initialized;
    return this.availableCommands;
  }

  private async cacheAvailableCommands(data: unknown): Promise<void> {
    await handleCommandsAvailable(data, {
      setAvailableCommands: async commands => {
        await this.ctx.storage.put(AVAILABLE_COMMANDS_KEY, commands);
        this.availableCommands = commands;
        this.emitSynthetic('commands.available', commands, 'commands-available');
      },
      logger: {
        info: message => logger.withFields({ sessionId: this.sessionId }).info(message),
        warn: message => logger.withFields({ sessionId: this.sessionId }).warn(message),
      },
    });
  }

  /**
   * The one-time adoption source for this chat's workspace authority: the
   * stored runtime authorization and the legacy child registry, only when this
   * chat created its workspace and may launch children. The workspace Durable
   * Object owns both after adoption.
   */
  async exportWorkspaceAuthoritySeed(): Promise<WorkspaceAuthoritySeed | null> {
    await this.initialized;
    const metadata = this.metadata;
    if (
      this.hasFactoryGrant() ||
      metadata?.allowSubagentSessions !== true ||
      !isWorkspaceAnchorMetadata(metadata)
    ) {
      return null;
    }
    const authorization = await this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY);
    if (authorization === undefined) return null;
    const sidebarParent = WorkspaceParentBindingSchema.safeParse(
      await this.ctx.storage.get('uts_sidebar_parent')
    );
    const children = this.db
      .select({
        cloudAgentSessionId: cloudAgentChildSessions.child_session_id,
        initialMessageId: cloudAgentChildSessions.initial_message_id,
        worktreeId: cloudAgentChildSessions.worktree_id,
      })
      .from(cloudAgentChildSessions)
      .orderBy(asc(cloudAgentChildSessions.child_session_id))
      .limit(LEGACY_CHILD_REGISTRY_EXPORT_LIMIT)
      .all();
    return {
      metadata,
      authorization,
      ...(sidebarParent.success ? { sidebarParent: sidebarParent.data } : {}),
      children: children.map(row => ({
        cloudAgentSessionId: row.cloudAgentSessionId,
        ...(row.initialMessageId === null ? {} : { initialMessageId: row.initialMessageId }),
        ...(row.worktreeId === null ? {} : { worktreeId: row.worktreeId }),
      })),
    };
  }

  /**
   * H4/R1: mints and persists the runtime credential proxy handle for a connected
   * route. The Sandbox DO reads its own allocation fence and passes it in, so this
   * never calls back into the Sandbox DO queue.
   */
  async issueRuntimeCredentialProxyGrant(
    fence: ControlRuntimeCredentialProxyFence,
    issuance?: RuntimeProxyIssuance
  ): Promise<RuntimeProxyGrantIssuance> {
    await this.initialized;
    // An invalid RUNTIME_HANDLE_ISSUER denies issuance for every runtime kind.
    if (resolveRuntimeHandleIssuer(this.env.RUNTIME_HANDLE_ISSUER) === null) return null;
    const delegation = await this.readUtsRuntimeDelegation();
    if (delegation !== undefined) {
      if (this.hasFactoryGrant()) return null;
      return issuePersistedRuntimeProxyGrant({
        env: this.env,
        ctx: this.ctx,
        storage: this.ctx.storage,
        metadata: this.metadata,
        authorization: null,
        fence,
        token: null,
        mode: 'contained',
        delegation,
        // Delegated-runtime handles have no sandbox grant yet; keep the matched Worker issuer.
        issuer: 'legacy',
      });
    }
    // A stop that settles while this call is in flight fences it even before its attempt is known.
    const stopEpoch = this.workspaceStop.epoch;
    // Read the backing token first so metadata/authorization are read after it and
    // reflect the latest state at issuance time (parity with the legacy
    // `SandboxSession.ts` token-then-fence read order). Only its expiry is read,
    // and every destination's token shares it.
    const botRuntime = await this.isReservedBot();
    const destination = botRuntime ? 'kilo-gateway' : 'kilo-api';
    const token = await this.getRuntimeToken(destination).catch((error: unknown) => {
      const denial = runtimeProxyAuthorizationDenial(error);
      if (denial) return denial;
      throw error;
    });
    if (token !== null && typeof token !== 'string') return token;
    let metadata = await this.getMetadata();
    // C5: the allocation admits its sandbox grant before the handle exists; a failed write fails it.
    // It runs in the serial queue, so a stop or delete either ends what it reserved or runs first.
    let sandboxSessionKey: string | undefined;
    const grantSelected = !botRuntime && (await this.sandboxGrantSelected());
    // A UTS handle names its sandbox grant, so the grant gate selects the issuer too: until the
    // grant routes are deployed, user runtimes keep the Worker-signed handle.
    const issuer = grantSelected ? 'uts' : 'legacy';
    if (grantSelected) {
      const attemptId = issuance?.attemptId;
      if (attemptId === undefined) return null;
      const admission = await this.enqueue('issueRuntimeCredentialProxyGrant', async () => {
        // Checked in the queue after any stop or delete queued ahead of this call: only the
        // session's current route attempt, with no stop settled since the call began, admits.
        // A Stop clears the current attempt and a new attempt replaces it, so a frame of any
        // earlier attempt, even on an allocation a newer attempt shares, admits nothing.
        if (this.registration === null || this.workspaceStop.epoch !== stopEpoch) {
          return 'unavailable' as const;
        }
        metadata = await this.getMetadata();
        const authorization = RuntimeAuthorizationSchema.safeParse(
          await this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY)
        );
        if (!authorization.success || metadata === null) return 'unavailable' as const;
        const outcome = await admitSandboxGrant({
          env: this.env,
          ctx: this.ctx,
          storage: this.ctx.storage,
          sessionId: metadata.identity.sessionId,
          authorization: authorization.data,
          allocationId: fence.allocationId,
          attemptId,
        });
        // A superseded allocation's grant ends now, or from the alarm, whatever this admission found.
        await this.retireSandboxGrantsNow(false);
        return outcome;
      });
      if (admission === 'refused') return { type: 'denied', reason: 'issuer_refused' };
      if (admission === 'unavailable') return null;
      sandboxSessionKey = admission.sessionKey;
    }
    const authorization = await this.runtimeProxyBacking();
    return issuePersistedRuntimeProxyGrant({
      env: this.env,
      ctx: this.ctx,
      storage: this.ctx.storage,
      metadata,
      authorization,
      fence,
      token,
      mode: 'contained',
      ...(sandboxSessionKey === undefined ? {} : { sandboxSessionKey }),
      issuer,
      botRuntime,
    });
  }

  /**
   * H4: resolves a runtime credential proxy handle for the runtime credential
   * proxy endpoint. The handle is minted and bound by the Sandbox DO when it
   * sends `session.prepare` on a connected socket (R1).
   */
  async resolveRuntimeCredentialProxyGrant(
    handle: string,
    originProof?: string,
    destination?: RuntimeTokenDestination | 'ingest-binding',
    allowUtsInference = false,
    /** The kilo session being uploaded, which may belong to a sibling root of the same scope. */
    uploadSessionID?: string,
    /** Set only by the Session Sync upload authorization; legacy ingest and export omit it. */
    uploadIntent?: 'session-sync',
    /** Claims the Worker ingress already verified for this exact UTS handle. */
    verifiedClaims?: RuntimeProxyHandleClaims
  ): Promise<RuntimeProxyGrantResolution> {
    // A receipt records the decision, never the handle, the origin proof or the credential.
    const startedAt = Date.now();
    const receipt = async (
      outcome: 'allowed' | 'denied' | 'error',
      decision: 'grant_returned' | 'grant_denied' | 'resolution_error'
    ): Promise<void> => {
      await logRuntimeProxyReceipt({
        operation: 'resolveRuntimeCredentialProxyGrant',
        outcome,
        caller: destination === 'ingest-binding' ? 'session-ingest' : 'runtime-credential-proxy',
        decision,
        sessionId: this.metadata?.identity.sessionId,
        sandboxId: this.metadata?.workspace?.sandboxId,
        startedAt,
      });
    };
    try {
      const resolution = await this.resolveRuntimeProxyGrant(
        handle,
        originProof,
        destination,
        allowUtsInference,
        undefined,
        uploadSessionID,
        uploadIntent,
        verifiedClaims
      );
      const denied = resolution === null || ('type' in resolution && resolution.type === 'denied');
      await receipt(denied ? 'denied' : 'allowed', denied ? 'grant_denied' : 'grant_returned');
      return resolution;
    } catch (error) {
      await receipt('error', 'resolution_error');
      if (error instanceof FactoryGrantUnavailableError) return { type: 'unavailable' };
      throw error;
    }
  }

  async resolvePresenceRunnerGrant(handle: string, originProof: string) {
    const credential = await this.resolveRuntimeProxyGrant(
      handle,
      originProof,
      'ingest-binding',
      false,
      'presence-runner'
    );
    if (!credential || 'type' in credential || !credential.verifiedAllocationId) return null;
    return {
      userId: credential.runtimeAuthorization.userId,
      organizationId: credential.organizationId,
      verifiedAllocationId: credential.verifiedAllocationId,
    };
  }

  /**
   * Authorizes one personal commit-signing attempt for a handle the Worker
   * facade already verified. The handle must match this session's persisted
   * runtime grant, and the Sandbox DO must still see a live binding for the
   * routed session; that DO then applies its strict origin, wrapper, workspace
   * unanimity and daily quota gates.
   */
  async authorizeGitCommitSigning(
    handle: string,
    originProof?: string
  ): Promise<SessionGitCommitSigningAuthorization> {
    return this.authorizeGitCommitSigningFor(handle, {
      proof: 'runtime-proxy-origin',
      ...(originProof === undefined ? {} : { originProof }),
    });
  }

  /**
   * Authorizes one personal commit-signing attempt for an AWS EC2 sandbox. The
   * stack proxy presents its grant row as the proof; the Sandbox DO checks that
   * row against the live EC2 workspace before it applies the signing gates. The
   * grant's sandbox must be this session's own sandbox.
   */
  async authorizeAwsGitCommitSigning(
    handle: string,
    proof: { instanceId: string; allocationId: string },
    sandboxId: string
  ): Promise<SessionGitCommitSigningAuthorization> {
    return this.authorizeGitCommitSigningFor(handle, {
      proof: 'aws-stack-proxy',
      awsProof: proof,
      sandboxId,
    });
  }

  private async authorizeGitCommitSigningFor(
    handle: string,
    gate:
      | { proof: 'runtime-proxy-origin'; originProof?: string }
      | {
          proof: 'aws-stack-proxy';
          awsProof: { instanceId: string; allocationId: string };
          sandboxId: string;
        }
  ): Promise<SessionGitCommitSigningAuthorization> {
    await this.initialized;
    const metadata = await this.getMetadata();
    const sandboxId = metadata?.workspace?.sandboxId;
    const kiloSessionId = metadata?.auth.kiloSessionId;
    const directory = this.registration?.spec.directory ?? metadata?.workspace?.workspacePath;
    if (
      metadata === null ||
      this.hasFactoryGrant() ||
      sandboxId === undefined ||
      kiloSessionId === undefined ||
      directory === undefined ||
      (gate.proof === 'aws-stack-proxy' && gate.sandboxId !== sandboxId)
    ) {
      return {
        type: 'denied',
        reason: 'handle_invalid',
        ...(sandboxId === undefined ? {} : { sandboxId }),
      };
    }
    let secret: string | null;
    try {
      secret = await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx);
    } catch (error) {
      if (secretReadFailure(error)?.retryable) return { type: 'unavailable' };
      secret = null;
    }
    const issuer = await this.runtimeHandleIssuer();
    const method = runtimeHandleVerificationMethod(issuer, handle);
    const claims =
      method === 'uts'
        ? await verifyRuntimeCredentialProxyHandle(this.env, handle, this.ctx)
        : method === 'legacy'
          ? verifyRuntimeCredentialProxyHandleWithSecret(secret, handle)
          : null;
    const [storedGrant, authorization, delegation] = await Promise.all([
      this.ctx.storage.get<unknown>(RUNTIME_PROXY_GRANT_KEY),
      this.runtimeProxyBacking(),
      this.readUtsRuntimeDelegation(),
    ]);
    const stored = runtimeProxyGrantSchema.safeParse(storedGrant);
    const now = Date.now();
    // A reissued or revoked authorization mints a new id, and the grant it
    // replaced can no longer sign even while its route and SCM grant stay live.
    // A delegated runtime binds the same grant to its custody instead.
    const grantAuthorizationId = stored.success ? stored.data.authorizationId : null;
    const authorizationLive =
      authorization !== null &&
      authorization.state === 'active' &&
      Date.parse(authorization.delegationExpiresAt) > now;
    const delegationLive =
      delegation !== undefined &&
      !delegation.revoked &&
      delegation.deadlineSeconds * 1000 > now &&
      delegationMatchesMetadata(delegation, metadata);
    if (
      secret === null ||
      claims === null ||
      !('sessionId' in claims) ||
      claims.sessionId !== this.sessionId ||
      claims.userId !== metadata.identity.userId ||
      claims.kiloSessionId !== kiloSessionId ||
      !stored.success ||
      !(
        (authorizationLive && authorization.id === grantAuthorizationId) ||
        (delegationLive && delegation.proxyAuthorizationId === grantAuthorizationId)
      ) ||
      !matchesRuntimeProxyGrantHandle(stored.data, claims)
    ) {
      return { type: 'denied', reason: 'handle_invalid', sandboxId };
    }
    if (this.sandboxPeerFor(sandboxId) === null) return { type: 'unavailable' };
    let fence: Awaited<ReturnType<typeof readRuntimeProxyFence>>;
    try {
      fence = await readRuntimeProxyFence({
        getPeer: () => this.sandboxPeerFor(sandboxId),
        request: {
          ownerId: metadata.identity.userId,
          sessionId: metadata.identity.sessionId,
          kiloSessionId,
          directory,
          handle,
          ...(gate.proof === 'runtime-proxy-origin' && gate.originProof !== undefined
            ? { originProof: gate.originProof }
            : {}),
        },
        correlation: {
          sessionId: metadata.identity.sessionId,
          kiloSessionId,
          sandboxId,
        },
        timeoutMs: this.sessionTimers().scopeResolutionMs,
      });
    } catch (error) {
      return classifyRuntimeProxyFenceError(error) === 'deny'
        ? { type: 'denied', reason: 'runtime_binding_changed', sandboxId }
        : { type: 'unavailable' };
    }
    if (fence === null) return { type: 'denied', reason: 'runtime_binding_changed', sandboxId };
    // A UTS handle names the connection it was minted for; a reconnect before
    // this call makes it stale. A Worker-signed handle keeps its grant binding.
    if ('fence' in claims && !runtimeProxyClaimsMatchFence(claims, fence.fence)) {
      return { type: 'denied', reason: 'runtime_binding_changed', sandboxId };
    }
    // The stored grant carries the physical binding for a Worker-signed handle,
    // whose claims name no fence. An allocation that was replaced cannot sign.
    if (!sameRuntimeProxyGrantFence(stored.data, fence.fence)) {
      return { type: 'denied', reason: 'runtime_binding_changed', sandboxId };
    }
    const peer = this.sandboxPeerFor(sandboxId);
    if (peer === null) return { type: 'unavailable' };
    try {
      return await withTimeout(
        peer.authorizeGitCommitSigning({
          sessionId: this.sessionId,
          fence: fence.fence,
          ...(gate.proof === 'runtime-proxy-origin'
            ? gate.originProof === undefined
              ? {}
              : { originProof: gate.originProof }
            : { awsProof: gate.awsProof }),
        }),
        this.sessionTimers().scopeResolutionMs,
        'Personal commit signing authorization timed out'
      );
    } catch {
      return { type: 'unavailable' };
    }
  }

  /**
   * The Sandbox DO's ordered lease bind: the only writer of Session Sync's producer lease. The
   * incoming `incarnationSeq` is strictly monotonic at the Sandbox DO, so a resumed caller from an
   * older incarnation is refused without any Session Sync call. The optional second argument is
   * the caller's timeout budget; an older Session DO ignores it and older Sandbox DOs omit it.
   */
  async ensureHostedLease(input: unknown, options?: unknown): Promise<HostedLeaseDecision> {
    const parsedOptions = z
      .object({ timeoutMs: z.number().finite().nonnegative().optional() })
      .optional()
      .safeParse(options);
    const requestedTimeoutMs = parsedOptions.success ? parsedOptions.data?.timeoutMs : undefined;
    // The default budget also starts at RPC entry: an older Sandbox DO omits options, and a stall
    // in `initialized` must not restart a fresh timeout after the caller has already given up.
    const deadlineAt = Date.now() + (requestedTimeoutMs ?? HOSTED_LEASE_BIND_MS);
    await this.initialized;
    const parsed = z
      .strictObject({
        allocationID: z.string().min(1).max(256),
        wrapperInstanceID: z.string().min(1).max(256),
        incarnationSeq: z.number().int().nonnegative(),
      })
      .safeParse(input);
    if (!parsed.success) return { kind: 'stale_incarnation' };
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return { kind: 'unavailable', code: 'timeout' };
    this.announceHostedSession();
    return await this.hostedLease.bind(parsed.data, { timeoutMs: remaining });
  }

  /**
   * A read-only view of this session's committed lease for one verified runtime incarnation. It
   * never advances the lease; an upload authorization is not an ordering authority.
   */
  async readHostedProducer(input: unknown): Promise<HostedLeaseRead> {
    await this.initialized;
    const parsed = z
      .strictObject({
        allocationID: z.string().min(1).max(256),
        wrapperInstanceID: z.string().min(1).max(256),
      })
      .safeParse(input);
    if (!parsed.success) return { kind: 'none' };
    this.announceHostedSession();
    return this.hostedLease.readVerified(parsed.data);
  }

  /**
   * The Session Sync identity of this session, or null before it is registered. A subagent child
   * is not a workspace chat: it stays a native `idle_90d` session, is never precreated as hosted,
   * and has no producer lease of its own.
   */
  private hostedSessionIdentity(): {
    kiloSessionId: string;
    cloudAgentSessionId: string;
    userId: string;
    organizationId: string | null;
  } | null {
    const metadata = this.metadata;
    const registration = this.registration;
    if (metadata === null || registration === null) return null;
    if (metadata.parentCloudAgentSessionId !== undefined) return null;
    return {
      kiloSessionId: registration.spec.kiloSessionId,
      cloudAgentSessionId: this.sessionId,
      userId: metadata.identity.userId,
      organizationId: metadata.identity.orgId ?? null,
    };
  }

  /**
   * Mirrors one committed list-status snapshot into the hosted summary. Status and activity only.
   * The snapshot's `rename` is the CLI's generated title, which must never replace the user's.
   */
  private mirrorHostedMetadata(update: PublishCloudAgentSessionStatusParams): Promise<unknown> {
    const identity = this.hostedSessionIdentity();
    if (identity === null) return Promise.resolve();
    const activityAt =
      update.lastActivityAt === undefined ? undefined : Date.parse(update.lastActivityAt);
    return updateHostedSessionMetadata(this.env, this.ctx, {
      ...identity,
      status: update.status,
      ...(activityAt === undefined || !Number.isFinite(activityAt) ? {} : { activityAt }),
    });
  }

  /**
   * The hosted producer for one upload authorization. It is read-only: a stored lease bound to the
   * verified incarnation attaches directly. Otherwise it asks the Sandbox DO to bind its own
   * current incarnation, never the caller's possibly paused pair. That covers a first bind and a
   * restart whose bind was skipped or failed: a matching answer attaches, an answer for another
   * pair denies the stale caller, and an unreachable bind throws so Session Sync answers a
   * retryable 503.
   */
  private async hostedProducerForUpload(input: {
    uploadSessionID: string | undefined;
    verified: { allocationID: string; wrapperInstanceID: string };
    scopeView: ScopeGrantView | undefined;
    userId: string;
    peer: ControlPlaneSandboxPeer | null;
  }): Promise<HostedProducer | 'deny' | undefined> {
    const identity = this.hostedSessionIdentity();
    // A wiped handle owner has no identity of its own, but a surviving sibling chat can still be
    // resolved from the scope view. Without an explicit uploaded session there is nothing to map.
    if (identity === null && input.uploadSessionID === undefined) return undefined;
    const owner = uploadLeaseOwner({
      kiloSessionId: input.uploadSessionID,
      // The DO's own session id is always known, even when the hosted identity is not. It makes
      // the session's own member root in its sandbox grant classify as self, never as its sibling.
      selfKiloSessionId: identity?.kiloSessionId ?? '',
      selfCloudAgentSessionId: this.sessionId,
      memberRoots: input.scopeView?.memberRoots ?? [],
    });
    // A subagent child is a native `idle_90d` session, never a precreated hosted session.
    if (owner.kind === 'descendant') return undefined;
    // Only a confirmed subagent child uploads without a producer. A self root whose hosted
    // identity is unreadable (an unreadable registration or a wiped owner) still resolves its own
    // verified lease: Session Sync refuses a write that omits a producer it already committed.
    if (
      owner.kind === 'self' &&
      identity === null &&
      this.metadata?.parentCloudAgentSessionId !== undefined
    ) {
      return undefined;
    }
    const ownerCloudAgentSessionId =
      owner.kind === 'self' ? this.sessionId : owner.cloudAgentSessionId;
    const read = async (): Promise<HostedLeaseRead> =>
      owner.kind === 'self'
        ? this.hostedLease.readVerified(input.verified)
        : await this.readRemoteHostedProducer(
            input.userId,
            ownerCloudAgentSessionId,
            input.verified
          );
    const lease = await read();
    const action = uploadLeaseAction(lease);
    if (action.kind === 'attach')
      return { allocationID: input.verified.allocationID, producerEpoch: action.producerEpoch };
    if (action.kind === 'omit') return undefined;
    // Nothing bound for this incarnation, or a cached pair from an earlier one: the Sandbox DO
    // checks with its own current incarnation. A confirmed non-hosted session uploads without a
    // producer; a stale caller is denied; a configured deployment retries instead of answering a
    // non-retryable 403.
    const bind = await this.ensureHostedLeaseFromSandbox(input.peer, ownerCloudAgentSessionId);
    const bound = uploadLeaseFromBind({
      verified: input.verified,
      result: bind,
      leaseConfigured: this.env.SESSION_SYNC !== undefined && this.env.STS !== undefined,
    });
    if (bound.kind === 'attach')
      return { allocationID: input.verified.allocationID, producerEpoch: bound.producerEpoch };
    if (bound.kind === 'omit') return undefined;
    if (bound.kind === 'deny') return 'deny';
    throw new HostedLeaseUnavailableError('lease_unbound');
  }

  /**
   * Adds the hosted producer to a resolved credential when the grant is for Session Sync uploads.
   * A stale caller is denied; a missing committed lease asks the Sandbox DO to bind and then
   * re-reads. A transient failure throws a retryable error instead of omitting the producer, so
   * Session Sync answers 503 rather than a non-retryable 403.
   */
  private async attachHostedProducer(
    credential: RuntimeProxyCredential,
    input: {
      ingestDestination: boolean;
      uploadSessionID: string | undefined;
      verified: { allocationID: string; wrapperInstanceID: string } | undefined;
      scopeView: ScopeGrantView | undefined;
    }
  ): Promise<RuntimeProxyCredential | 'deny'> {
    if (!input.ingestDestination) return credential;
    if (input.verified === undefined) {
      // A served grant always carries its verified fence. Without one the caller cannot be
      // matched to a lease; a session that has a committed lease must retry with a fresh handle.
      if (this.hostedLease.hasCommittedLease()) {
        throw new HostedLeaseUnavailableError('lease_unverified');
      }
      return credential;
    }
    // A wiped handle owner has no metadata, but its scope locator still reaches the sandbox peer,
    // so a surviving sibling's lease can be read and bound through the same fallback.
    const sandboxId = this.metadata?.workspace?.sandboxId ?? null;
    const peer = sandboxId === null ? this.scopeResolutionPeer() : this.sandboxPeerFor(sandboxId);
    const producer = await this.hostedProducerForUpload({
      uploadSessionID: input.uploadSessionID,
      verified: input.verified,
      scopeView: input.scopeView,
      userId: credential.runtimeAuthorization.userId,
      peer,
    });
    if (producer === 'deny') return 'deny';
    return producer === undefined ? credential : { ...credential, hostedProducer: producer };
  }

  private async readRemoteHostedProducer(
    userId: string,
    cloudAgentSessionId: string,
    verified: { allocationID: string; wrapperInstanceID: string }
  ): Promise<HostedLeaseRead> {
    const deadlineAt = Date.now() + HOSTED_LEASE_BIND_MS;
    return await withCallScope<HostedLeaseRead>({ deadlineAt }, () =>
      getSandboxSessionStub(this.env, userId, cloudAgentSessionId, {
        retry: stubRetryForDeadline(deadlineAt),
      }).readHostedProducer(verified)
    );
  }

  private async ensureHostedLeaseFromSandbox(
    peer: ControlPlaneSandboxPeer | null,
    cloudAgentSessionId: string
  ): Promise<SessionSyncLeaseBindResult> {
    if (peer === null) return { kind: 'unavailable' };
    try {
      return await withTimeout(
        peer.ensureSessionSyncLeaseForSession(cloudAgentSessionId),
        HOSTED_LEASE_BIND_MS,
        'Session Sync lease bind timed out'
      );
    } catch {
      return { kind: 'unavailable' };
    }
  }

  /** The one precreate call, replaceable in tests without a module mock. */
  private hostedPrecreate = precreateHostedSession;

  private hostedPrecreatePending(): boolean {
    return this.ctx.storage.kv.get<boolean>(HOSTED_PRECREATE_PENDING_KEY) === true;
  }

  private clearHostedPrecreatePending(): void {
    this.ctx.storage.kv.delete(HOSTED_PRECREATE_PENDING_KEY);
    this.ctx.storage.kv.delete(HOSTED_PRECREATE_RETRY_AT_KEY);
    this.ctx.storage.kv.delete(HOSTED_PRECREATE_RECOVERY_AT_KEY);
    this.ctx.storage.kv.delete(HOSTED_PRECREATE_FAILURES_KEY);
  }

  private async prepareHostedPrecreateRegistration(
    hostedRoot: boolean
  ): Promise<Record<string, unknown>> {
    if (!hostedRoot) return {};
    const recoveryAt = Date.now() + HOSTED_PRECREATE_INITIAL_RETRY_MS;
    await this.armHostedPrecreateRecovery(recoveryAt);
    return {
      [HOSTED_PRECREATE_PENDING_KEY]: true,
      [HOSTED_PRECREATE_RECOVERY_AT_KEY]: recoveryAt,
    };
  }

  private hostedPrecreateAlarmAt(now: number): number {
    const retryAt = this.ctx.storage.kv.get<number>(HOSTED_PRECREATE_RETRY_AT_KEY);
    if (typeof retryAt === 'number') return retryAt;
    const recoveryAt = this.ctx.storage.kv.get<number>(HOSTED_PRECREATE_RECOVERY_AT_KEY);
    if (typeof recoveryAt === 'number') return recoveryAt;
    return now;
  }

  private hostedPrecreateGateAt(respectInitialRecoveryDelay: boolean): number | undefined {
    const retryAt = this.ctx.storage.kv.get<number>(HOSTED_PRECREATE_RETRY_AT_KEY);
    if (typeof retryAt === 'number') return retryAt;
    if (!respectInitialRecoveryDelay) return undefined;
    const recoveryAt = this.ctx.storage.kv.get<number>(HOSTED_PRECREATE_RECOVERY_AT_KEY);
    return typeof recoveryAt === 'number' ? recoveryAt : undefined;
  }

  /** Arms the recovery without ever delaying an alarm another obligation already set earlier. */
  private async armHostedPrecreateRecovery(
    at = Date.now() + HOSTED_PRECREATE_INITIAL_RETRY_MS
  ): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    const maintenanceAt = this.ctx.storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
    saveMaintenanceAlarmAt(
      this.ctx.storage,
      firstAlarmAt(
        maintenanceAt === undefined
          ? existing !== null && !isStalePastAlarm(existing)
            ? existing
            : null
          : isStalePastAlarm(maintenanceAt)
            ? null
            : maintenanceAt,
        at
      )
    );
    if (shouldReplaceAlarm(existing, at)) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Runs the pending precreate. The flag is written atomically with the registration, so an
   * eviction between the registration write and this call still recovers. A failure keeps the
   * flag and backs off; success, an existing hosted row, a tombstone, an exhausted tenant budget,
   * or an unconfigured deployment clears it.
   *
   * The attempt shares {@link runHostedCreation} with the lease bind, so a sandbox hello that starts
   * this recovery and then binds cannot make two refused attempts: whichever runs second re-reads
   * the decision and stops.
   */
  private async retryHostedPrecreate(options?: {
    respectInitialRecoveryDelay?: boolean;
  }): Promise<void> {
    const { respectInitialRecoveryDelay = false } = options ?? {};
    if (!this.hostedPrecreatePending()) return;
    const identity = this.hostedSessionIdentity();
    if (identity === null) {
      this.clearHostedPrecreatePending();
      return;
    }
    if (readHostedRefusal(this.ctx.storage.kv) !== undefined) {
      this.clearHostedPrecreatePending();
      return;
    }
    const gateAt = this.hostedPrecreateGateAt(respectInitialRecoveryDelay);
    if (gateAt !== undefined && gateAt > Date.now()) return;
    await this.runHostedCreation(async () => {
      // An overlapping attempt may have finished while this one waited for its turn.
      if (!this.hostedPrecreatePending()) return;
      if (readHostedRefusal(this.ctx.storage.kv) !== undefined) {
        this.clearHostedPrecreatePending();
        return;
      }
      const queuedGateAt = this.hostedPrecreateGateAt(respectInitialRecoveryDelay);
      if (queuedGateAt !== undefined && queuedGateAt > Date.now()) return;
      const result = await this.hostedPrecreate(this.env, this.ctx, {
        ...identity,
        createdOnPlatform: this.metadata?.identity.createdOnPlatform ?? null,
      });
      if (result === 'hosted_storage_limit') {
        // The one identifier-free warning is written where the refusal is first recorded. An open
        // chat also receives the state change, so a metadata read that raced this outcome still
        // shows the reason without a reload.
        if (recordHostedRefusal(this.ctx.storage.kv, HOSTED_STORAGE_LIMIT_CODE)) {
          this.emitHostedStorageLimit(true);
        }
        this.clearHostedPrecreatePending();
        return;
      }
      if (result === 'failed') {
        const failures = (this.ctx.storage.kv.get<number>(HOSTED_PRECREATE_FAILURES_KEY) ?? 0) + 1;
        const delay = Math.min(
          HOSTED_PRECREATE_INITIAL_RETRY_MS * 2 ** (failures - 1),
          HOSTED_PRECREATE_MAX_RETRY_MS
        );
        const retryAt = Date.now() + delay;
        this.ctx.storage.kv.put(HOSTED_PRECREATE_FAILURES_KEY, failures);
        this.ctx.storage.kv.put(HOSTED_PRECREATE_RETRY_AT_KEY, retryAt);
        await this.armHostedPrecreateRecovery(retryAt);
        return;
      }
      this.clearHostedPrecreatePending();
    });
  }

  private announceHostedSession(): void {
    if (!this.hostedPrecreatePending()) return;
    this.ctx.waitUntil(this.retryHostedPrecreate().catch(() => undefined));
  }

  private async resolveRuntimeProxyGrant(
    handle: string,
    originProof: string | undefined,
    destination: RuntimeTokenDestination | 'ingest-binding' | undefined,
    allowUtsInference: boolean,
    purpose?: 'presence-runner',
    uploadSessionID?: string,
    uploadIntent?: 'session-sync',
    verifiedClaims?: RuntimeProxyHandleClaims
  ): Promise<RuntimeProxyGrantResolution> {
    await this.initialized;
    const botRuntime = await this.isReservedBot();
    const target =
      destination === 'ingest-binding'
        ? botRuntime
          ? 'kilo-gateway'
          : 'session-ingest'
        : RuntimeTokenDestinationSchema.optional().parse(destination);
    let local: RuntimeProxyCredential | null = null;
    let localScopeView: ScopeGrantView | undefined;
    let verifiedAllocationId: string | undefined;
    let fenceAllocationID: string | undefined;
    let fenceWrapperInstanceID: string | undefined;
    let localDenial: RuntimeProxyAuthorizationDenial | null = null;
    let admittedSandboxId: string | undefined;
    const readers = {
      env: this.env,
      ctx: this.ctx,
      storage: this.ctx.storage,
      handle,
      metadata: () => this.getMetadata(),
      authorization: () => this.runtimeProxyBacking(),
    };
    try {
      local = await resolvePersistedRuntimeProxyCredential({
        ...readers,
        delegation: () => this.readUtsRuntimeDelegation(),
        allowUtsInference:
          target === 'kilo-gateway' && allowUtsInference && !this.hasFactoryGrant(),
        inferenceToken: custody => this.readUtsInferenceToken(custody),
        fence: async () => {
          const metadata = await this.getMetadata();
          const kiloSessionId = metadata?.auth.kiloSessionId;
          const sandboxId = metadata?.workspace?.sandboxId;
          const directory = this.registration?.spec.directory ?? metadata?.workspace?.workspacePath;
          if (!metadata || !kiloSessionId || !sandboxId || !directory) return null;
          const result = await readRuntimeProxyFence({
            getPeer: () => this.sandboxPeerFor(sandboxId),
            request: {
              ownerId: metadata.identity.userId,
              sessionId: metadata.identity.sessionId,
              kiloSessionId,
              directory,
              handle,
              originProof,
              ...(purpose === undefined ? {} : { purpose }),
            },
            correlation: { sessionId: metadata.identity.sessionId, kiloSessionId, sandboxId },
            timeoutMs: this.sessionTimers().scopeResolutionMs,
          });
          verifiedAllocationId = result?.verifiedAllocationId;
          // The fence is the Sandbox DO's authenticated view of the live runtime incarnation: the
          // presented handle must match it, so its allocation and wrapper ids are the verified pair
          // the Session Sync lease is bound to.
          fenceAllocationID = result?.fence.allocationId;
          fenceWrapperInstanceID = result?.fence.wrapperInstanceId;
          if (purpose === 'presence-runner' && !verifiedAllocationId) return null;
          if (result) admittedSandboxId ??= sandboxId;
          localScopeView = result?.scopeView;
          return result?.fence ?? null;
        },
        token: (secret, beforeRenew, issuer) =>
          this.getStoredRuntimeToken(secret, target, beforeRenew, issuer),
        mintsPerRequest: (await this.sandboxGrantScope(target)) !== null,
        issuer: await this.runtimeHandleIssuer(),
        verifiedClaims,
      });
    } catch (error) {
      const fenceOutcome = classifyRuntimeProxyFenceError(error);
      // A stale accepted handle denies. A fence transport failure, and every
      // other outcome, rethrows so the facade answers its retryable 503.
      if (fenceOutcome === 'deny') return null;
      if (fenceOutcome === 'retry') throw error;
      // A revoked or expired local runtime authorization is the one outcome
      // that scope resolution serves, through a surviving member.
      localDenial = fenceOutcome;
    }
    if (local) {
      const withProducer = await this.attachHostedProducer(local, {
        ingestDestination: uploadIntent === 'session-sync',
        uploadSessionID,
        verified:
          fenceAllocationID !== undefined && fenceWrapperInstanceID !== undefined
            ? { allocationID: fenceAllocationID, wrapperInstanceID: fenceWrapperInstanceID }
            : undefined,
        scopeView: localScopeView,
      });
      if (withProducer === 'deny') return null;
      if (!botRuntime && localScopeView === undefined && purpose === undefined) return withProducer;
      return {
        ...withProducer,
        ...(botRuntime ? { botRuntime: true } : {}),
        ...(localScopeView === undefined ? {} : { scopeView: localScopeView }),
        ...(verifiedAllocationId === undefined ? {} : { verifiedAllocationId }),
      };
    }
    if (this.hasFactoryGrant() || this.metadata?.auth.runtimeCredentialKind === 'uts-inference')
      return null;
    if (this.metadata?.auth.botRuntime !== true && this.hasSharedScope()) {
      // A caller without a destination cannot be served: tokens are issued per
      // destination, so it never asks the scope members.
      if (target === undefined) {
        logRuntimeAuthorizationDiagnostic(
          this.metadata?.identity.sessionId,
          'renewal',
          'destination_required'
        );
        return null;
      }
      const fromScope = await this.resolveRuntimeCredentialProxyGrantFromScope(
        handle,
        originProof,
        target,
        purpose
      );
      if (fromScope === undefined && localDenial !== null) {
        throw new Error('Runtime credential proxy scope resolution unavailable');
      }
      if (fromScope) {
        const withProducer = await this.attachHostedProducer(fromScope, {
          ingestDestination: uploadIntent === 'session-sync',
          uploadSessionID,
          verified:
            fromScope.verifiedAllocationId !== undefined &&
            fromScope.verifiedWrapperInstanceId !== undefined
              ? {
                  allocationID: fromScope.verifiedAllocationId,
                  wrapperInstanceID: fromScope.verifiedWrapperInstanceId,
                }
              : undefined,
          scopeView: fromScope.scopeView,
        });
        return withProducer === 'deny' ? null : withProducer;
      }
    }
    if (!localDenial) return null;
    return confirmRuntimeProxyAuthorizationDenial({
      ...readers,
      issuer: await this.runtimeHandleIssuer(),
      denial: localDenial,
      admittedSandboxId,
      allocation: sandboxId =>
        this.readRuntimeProxyDenialState(sandboxId, 'getAllocationState', peer =>
          peer.getAllocationState()
        ),
      route: async sandboxId =>
        (
          await this.readRuntimeProxyDenialState(sandboxId, 'status', peer =>
            peer.status({ sessionId: this.sessionId })
          )
        ).view.state,
    });
  }

  private async readRuntimeProxyDenialState<T>(
    sandboxId: string,
    operation: 'getAllocationState' | 'status',
    read: (peer: ControlPlaneSandboxPeer) => Promise<T>
  ): Promise<T> {
    const peer = this.sandboxPeerFor(sandboxId);
    if (!peer) throw new Error('Runtime credential proxy sandbox peer unavailable');
    return withTimeout(
      read(peer),
      this.sessionTimers().scopeResolutionMs,
      `Runtime credential proxy ${operation} timed out`
    );
  }

  /** Whether this Session DO can have a canonical scope grant in the sandbox. */
  private hasSharedScope(): boolean {
    if (this.wipeLocator !== null) return true;
    const worktreeId = this.metadata?.workspace?.worktreeId;
    return typeof worktreeId === 'string' && worktreeId.length > 0;
  }

  /**
   * Asks the Sandbox DO to serve the handle through a surviving member of the
   * canonical scope when this Session DO cannot serve it locally (revoked or
   * expired grant, no metadata, fence gone, wipe). A denied scope returns null;
   * no peer returns undefined, and transport or lookup faults throw.
   */
  private async resolveRuntimeCredentialProxyGrantFromScope(
    handle: string,
    originProof: string | undefined,
    destination: RuntimeTokenDestination | undefined,
    purpose?: 'presence-runner'
  ): Promise<RuntimeProxyCredential | null | undefined> {
    const peer = this.scopeResolutionPeer();
    if (peer === null) return undefined;
    let outcome: ScopeHandleResolution;
    try {
      outcome = await withTimeout(
        (this.scopeResolutionPeer() ?? peer).resolveScopeHandle({
          handle,
          originProof,
          ...(purpose === undefined ? {} : { purpose }),
          ...(destination === undefined ? {} : { destination }),
        }),
        this.sessionTimers().scopeResolutionMs,
        'Scope handle resolution timed out'
      );
    } catch {
      throw new Error('Runtime credential proxy scope resolution unavailable');
    }
    if (outcome.type === 'unavailable') {
      throw new Error('Runtime credential proxy scope resolution unavailable');
    }
    if (outcome.type === 'denied') return null;
    if (purpose === 'presence-runner' && !outcome.verifiedAllocationId) return null;
    return {
      token: outcome.token,
      ...(outcome.organizationId === undefined ? {} : { organizationId: outcome.organizationId }),
      runtimeAuthorization: outcome.runtimeAuthorization,
      scopeView: outcome.scopeView,
      ...(outcome.verifiedAllocationId === undefined
        ? {}
        : { verifiedAllocationId: outcome.verifiedAllocationId }),
      ...(outcome.verifiedWrapperInstanceId === undefined
        ? {}
        : { verifiedWrapperInstanceId: outcome.verifiedWrapperInstanceId }),
    };
  }

  async hasSessionSyncDescendant(
    rootKiloSessionId: string,
    kiloSessionId: string,
    settleMs = 0
  ): Promise<boolean> {
    return (
      (await this.getSessionSyncDescendantState(rootKiloSessionId, kiloSessionId, settleMs)) ===
      'owned'
    );
  }

  async getSessionSyncDescendantState(
    rootKiloSessionId: string,
    kiloSessionId: string,
    settleMs = 0
  ): Promise<StoredHistoryLineageState['state']> {
    await this.initialized;
    if (this.registration?.spec.kiloSessionId !== rootKiloSessionId) return 'settled';
    // A non-finite budget would give the waiter a non-finite deadline, which a timer clamps to a
    // few milliseconds and then re-arms forever; treat it as no wait at this boundary.
    const budgetMs = Number.isFinite(settleMs) ? Math.max(0, settleMs) : 0;
    const stored = readStoredHistoryLineageState(this.db, rootKiloSessionId, kiloSessionId);
    if (stored.state !== 'missing' || budgetMs <= 0) return stored.state;
    // The runtime forwards a session's creation to this object, and an upload can read before that
    // delivery lands. Each wait follows the one session whose row is missing or lacks a usable
    // parent link that a live creation can still fill; a cycle or a chain deeper than the walk cap
    // is settled and never changes. The wait is memory only and bounded by the caller's budget; it
    // is not a retry of an answered read.
    const startedAt = Date.now();
    const deadline = startedAt + budgetMs;
    const answer = (state: StoredHistoryLineageState['state']) => {
      logger
        .withFields({
          event: 'session_sync_ownership_settle',
          sessionId: this.sessionId,
          settled: state === 'owned',
          waitedMs: Date.now() - startedAt,
        })
        .info('Upload waited for descendant lineage');
      return state;
    };
    let waiter: { promise: Promise<void>; cancel: () => void } | null = null;
    try {
      // Reuse the walk that decided to wait: no event can be stored between two synchronous reads,
      // so the waiter registers on that result. Walk again only after a wake.
      let state: StoredHistoryLineageState = stored;
      for (;;) {
        if (state.state === 'owned') return answer('owned');
        if (state.state === 'settled') return answer('settled');
        // The cap blocks only a new registration, after the walk above answered what is stored now.
        if (this.lineageWaiterCount >= LINEAGE_WAITER_MAX) return answer('missing');
        waiter = this.waitForLineageRow(state.kiloSessionId, deadline);
        if (waiter === null) return answer('missing');
        await waiter.promise;
        waiter = null;
        state = readStoredHistoryLineageState(this.db, rootKiloSessionId, kiloSessionId);
      }
    } finally {
      waiter?.cancel();
    }
  }

  /**
   * Registers one in-memory waiter for the next stored `session/<id>` row. Returns `null` when the
   * budget is spent, so a caller never waits without a deadline. The caller checks the waiter cap
   * before it registers.
   */
  private waitForLineageRow(
    kiloSessionId: string,
    deadline: number
  ): { promise: Promise<void>; cancel: () => void } | null {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    let waiters = this.lineageWaiters.get(kiloSessionId);
    if (waiters === undefined) {
      waiters = new Set();
      this.lineageWaiters.set(kiloSessionId, waiters);
    }
    const set = waiters;
    const entry: { timer?: ReturnType<typeof setTimeout> } = {};
    let resolveWaiter: () => void = () => undefined;
    const promise = new Promise<void>(resolve => {
      resolveWaiter = resolve;
    });
    const settle = () => {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      if (!set.delete(settle)) return;
      this.lineageWaiterCount -= 1;
      if (set.size === 0) this.lineageWaiters.delete(kiloSessionId);
      resolveWaiter();
    };
    entry.timer = setTimeout(settle, remaining);
    set.add(settle);
    this.lineageWaiterCount += 1;
    return { promise, cancel: settle };
  }

  /** Wakes every upload waiting for this session's lineage; each re-reads the stored chain once. */
  private settleLineageWaiters(kiloSessionId: string): void {
    const waiters = this.lineageWaiters.get(kiloSessionId);
    if (waiters === undefined) return;
    for (const settle of [...waiters]) settle();
  }

  /** Only a caller that opts in receives a revoked result. Successful results never change shape. */
  async getRuntimeToken(
    destination?: RuntimeTokenDestination
  ): Promise<string | { type: 'unavailable' } | null>;
  async getRuntimeToken(
    destination: RuntimeTokenDestination,
    revocation: 'return-revoked'
  ): Promise<RuntimeTokenPreflightOutcome>;
  async getRuntimeToken(
    destination?: RuntimeTokenDestination,
    revocation?: 'return-revoked'
  ): Promise<RuntimeTokenPreflightOutcome> {
    try {
      return await this.readRuntimeToken(destination);
    } catch (error) {
      if (error instanceof FactoryGrantUnavailableError) return { type: 'unavailable' };
      if (revocation === 'return-revoked') {
        if (error instanceof RuntimeAuthorizationRevokedError) return { type: 'revoked' };
        // Retryable secret-read failures lose their typed brand across the DO RPC boundary, so
        // return a plain serializable outcome the caller can classify as retryable.
        if (secretReadFailure(error)?.retryable) return { type: 'unavailable' };
      }
      // A refused runtime parent has no token, and no other credential stands in for it.
      if (error instanceof SessionIngestRuntimeDeniedError) return null;
      throw error;
    }
  }

  private async readRuntimeToken(
    destination?: RuntimeTokenDestination,
    admittedIssuer?: 'legacy' | 'uts'
  ): Promise<string | null> {
    const target = RuntimeTokenDestinationSchema.optional().parse(destination);
    const secret = await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx).catch(
      (error: unknown) => {
        if (secretReadFailure(error)?.retryable) throw error;
        return null;
      }
    );
    if (!secret) throw new Error('NEXTAUTH_SECRET is not configured on the worker');
    return await this.getStoredRuntimeToken(secret, target, undefined, admittedIssuer);
  }

  private async getStoredRuntimeToken(
    secret: string,
    destination: RuntimeTokenDestination | undefined,
    beforeRenew?: () => Promise<boolean>,
    admittedIssuer?: 'legacy' | 'uts'
  ) {
    await this.initialized;
    if (this.hasFactoryGrant()) {
      if (this.factoryTermination()) throw new RuntimeAuthorizationRevokedError();
      const grant = await this.currentFactoryGrant();
      if (grant === 'denied' || this.factoryTermination())
        throw new RuntimeAuthorizationRevokedError();
      if (grant === 'unavailable') throw new FactoryGrantUnavailableError();
    }
    // A draining Worker-signed handle has no UTS grant; serve its legacy backing token even
    // while the session has selected UTS for new handles.
    const grantScope = backingTokenGrantScope(
      admittedIssuer,
      await this.sandboxGrantScope(destination)
    );
    if (grantScope !== null) {
      // A selected destination is served only from the grant: no backing token, no fallback.
      const [authorization, proxyGrant] = await Promise.all([
        this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY),
        this.ctx.storage.get<unknown>(RUNTIME_PROXY_GRANT_KEY),
      ]);
      const parsedAuthorization = RuntimeAuthorizationSchema.safeParse(authorization);
      const parsedGrant = runtimeProxyGrantSchema.safeParse(proxyGrant);
      return mintSandboxGrantToken({
        env: this.env,
        ctx: this.ctx,
        storage: this.ctx.storage,
        scope: grantScope,
        authorization: parsedAuthorization.success ? parsedAuthorization.data : null,
        allocationId: parsedGrant.success ? parsedGrant.data.allocationId : null,
      });
    }
    const metadata = this.metadata;
    if (await this.isReservedBot()) {
      return destination === 'kilo-gateway' ? this.botRuntime.getToken(beforeRenew) : null;
    }
    if (destination === 'session-ingest') {
      // A runtime lease's own Session Ingest token, minted per destination from its parent;
      // `undefined` keeps the backing session token for a session without one. A refused parent
      // throws `SessionIngestRuntimeDeniedError`, which ends the request with no fallback.
      const runtime = await sessionIngestRuntimeToken({
        env: this.env,
        ctx: this.ctx,
        storage: this.ctx.storage,
        held: this.sessionIngestRuntimeHeld,
        beforeMint: beforeRenew,
      });
      if (runtime !== undefined) return runtime;
    }
    return renewStoredRuntimeAuthorization({
      metadata,
      beforeRenew,
      destination,
      getAuthorization: () => this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY),
      putAuthorization: authorization =>
        this.ctx.storage.put(RUNTIME_AUTHORIZATION_KEY, authorization),
      getMetadata: async () => this.metadata,
      putMetadata: async updated => {
        await this.ctx.storage.put(SESSION_METADATA_KEY, serializeSessionMetadata(updated));
        this.metadata = updated;
      },
      renew: authorization =>
        renewRuntimeAuthorization({
          authorization,
          secret,
          connectionString: this.env.HYPERDRIVE.connectionString,
          audienceMode: 'per-destination',
          onBindingRejected: reason =>
            logRuntimeAuthorizationDiagnostic(
              metadata?.identity.sessionId,
              'binding_check',
              reason
            ),
        }),
    });
  }

  /**
   * Renews this session's backing runtime token and returns it with the
   * organization and runtime-authorization identity the Sandbox DO needs for
   * attestation. Unlike `resolveRuntimeCredentialProxyGrant` it never matches a
   * presented handle against its own stored grant; the Sandbox DO has already
   * authorized the scope. It self-validates the expected scope and returns null
   * on mismatch, so a member whose metadata/registration drifted is skipped.
   */
  /** Whether this Session DO is the scope identity the input names. */
  private runtimeProxyScopeMatches(input: {
    sandboxId: string;
    directory: string;
    kiloSessionId: string;
  }): boolean {
    const metadata = this.metadata;
    if (metadata === null) return false;
    const directory = this.registration?.spec.directory ?? metadata.workspace?.workspacePath;
    const sandboxId = metadata.workspace?.sandboxId;
    return (
      sandboxId === input.sandboxId &&
      directory === input.directory &&
      metadata.auth.kiloSessionId === input.kiloSessionId
    );
  }

  async issueRuntimeProxyBackingToken(input: {
    sandboxId: string;
    directory: string;
    kiloSessionId: string;
    /** The service that receives the token. Only an earlier Worker version omits it. */
    destination?: RuntimeTokenDestination;
    /** How the scope member verified the presented handle. Only an earlier Worker version omits it. */
    issuer?: 'legacy' | 'uts';
  }): Promise<ScopeBackingAnswer> {
    await this.initialized;
    if (!this.runtimeProxyScopeMatches(input)) return null;
    // Scope handoff has no evidence of the requesting chat's workflow grant.
    if (this.hasFactoryGrant()) return SCOPE_BACKING_DENIED;
    let token: string | null;
    try {
      // An earlier Worker version omits the destination. It reads the canonical backend
      // audience and never a per-destination UTS grant, which it was not issued.
      const destination = input.destination ?? 'kilo-api';
      const admittedIssuer = input.destination === undefined ? 'legacy' : input.issuer;
      token = await this.readRuntimeToken(destination, admittedIssuer);
    } catch (error) {
      // Revoked/expired is a known denial for this member; anything else is a
      // real failure the Sandbox DO treats as `unavailable`.
      if (
        error instanceof RuntimeAuthorizationRevokedError ||
        error instanceof RuntimeAuthorizationExpiredError
      ) {
        return null;
      }
      // A refused runtime parent denies the whole handle: no other member serves it.
      if (error instanceof SessionIngestRuntimeDeniedError) return SCOPE_BACKING_DENIED;
      throw error;
    }
    if (!token) return null;
    const authorization = RuntimeAuthorizationSchema.safeParse(
      await this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY)
    );
    if (!authorization.success) return null;
    const current = authorization.data;
    if (current.state !== 'active' || Date.parse(current.delegationExpiresAt) <= Date.now()) {
      return null;
    }
    const organizationId = this.metadata?.identity.orgId;
    return {
      token,
      ...(organizationId === undefined ? {} : { organizationId }),
      runtimeAuthorization: {
        userId: current.userId,
        authorizationId: current.id,
        resourceId: current.resourceId,
      },
    };
  }

  /**
   * A read-only view of this member's live delegation expiry, for the Sandbox
   * DO's handoff selection. It applies the same scope self-validation as
   * `issueRuntimeProxyBackingToken` but never renews the backing token, and it
   * returns null when the authorization is absent, inactive, or already expired.
   */
  async getRuntimeProxyDelegationExpiresAt(input: {
    sandboxId: string;
    directory: string;
    kiloSessionId: string;
  }): Promise<number | null> {
    await this.initialized;
    if (this.hasFactoryGrant() || !this.runtimeProxyScopeMatches(input)) return null;
    const authorization = RuntimeAuthorizationSchema.safeParse(
      await this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY)
    );
    if (!authorization.success || authorization.data.state !== 'active') return null;
    const expiresAt = Date.parse(authorization.data.delegationExpiresAt);
    return Number.isFinite(expiresAt) && expiresAt > Date.now() ? expiresAt : null;
  }

  /**
   * The Sandbox DO that can still answer for a wiped issuer: registration first,
   * then live metadata, then the wipe locator.
   */
  private scopeResolutionPeer(): ControlPlaneSandboxPeer | null {
    const sandboxId =
      this.registration?.sandboxId ??
      this.metadata?.workspace?.sandboxId ??
      this.wipeLocator?.sandboxId;
    return sandboxId === undefined ? null : this.sandboxPeerFor(sandboxId);
  }

  private admissionAck(messageId: string): DurableAdmissionAck {
    const message = this.messages.find(candidate => candidate.messageId === messageId);
    return {
      success: true,
      outcome: 'queued',
      messageId,
      compatibilityDelivery: message?.state === 'accepted' ? 'sent' : 'queued',
    };
  }

  private matchesExistingRegistration(
    metadata: SessionMetadata,
    messageId: string | undefined,
    sandboxSelection: ControlPlaneSandboxSelection
  ): boolean {
    const existing = this.metadata;
    if (existing === null || this.registration === null) return false;
    return (
      existing.identity.userId === metadata.identity.userId &&
      existing.auth.factoryGrantId === metadata.auth.factoryGrantId &&
      (existing.identity.orgId ?? null) === (metadata.identity.orgId ?? null) &&
      (existing.allowSubagentSessions ?? false) === (metadata.allowSubagentSessions ?? false) &&
      existing.parentCloudAgentSessionId === metadata.parentCloudAgentSessionId &&
      sameRepository(existing.repository, metadata.repository) &&
      sameHostedGitHubRepositories(
        existing.hostedGitHubRepositories,
        metadata.hostedGitHubRepositories
      ) &&
      (existing.hostedGitHubRepositories === undefined ||
        existing.workspace?.generatedBranchName === metadata.workspace?.generatedBranchName) &&
      sameSandboxProviderBinding(
        getSandboxProviderBinding(existing),
        getSandboxProviderBinding(metadata)
      ) &&
      this.registration.sandboxId === metadata.workspace?.sandboxId &&
      (existing.workspace?.egressMode ?? 'unrestricted') ===
        (metadata.workspace?.egressMode ?? 'unrestricted') &&
      (this.registration.sandboxSelection?.egressMode ?? 'unrestricted') ===
        (sandboxSelection.egressMode ?? 'unrestricted') &&
      JSON.stringify(existing.workspace?.egressAllowlist ?? []) ===
        JSON.stringify(metadata.workspace?.egressAllowlist ?? []) &&
      JSON.stringify(this.registration.sandboxSelection?.egressAllowlist ?? []) ===
        JSON.stringify(sandboxSelection.egressAllowlist ?? []) &&
      (existing.workspace?.egressAudit ?? false) === (metadata.workspace?.egressAudit ?? false) &&
      (this.registration.sandboxSelection?.egressAudit ?? false) ===
        (sandboxSelection.egressAudit ?? false) &&
      (existing.initialMessage?.id ?? null) === (messageId ?? null) &&
      (existing.clone?.cloneUpToMessageId ?? null) === (metadata.clone?.cloneUpToMessageId ?? null)
    );
  }

  private envelopeKeys(): EnvelopeKeys {
    return cloudAgentEnvelopeKeys(this.env, 'cloud-agent-env');
  }

  private async unsealAuthorization(
    seal: string | undefined,
    metadata: SessionMetadata
  ): Promise<
    | { type: 'ok'; authorization: RuntimeAuthorization | undefined }
    | {
        type: 'failure';
        failure: ControlPlaneSessionCreateFailure;
        rejectionReason: RegistrationRejectionReason;
        secretFailure?: SecretReadFailure;
      }
  > {
    if (seal === undefined) {
      if (metadata.auth.factoryGrantId === undefined)
        return { type: 'ok', authorization: undefined };
      return {
        type: 'failure',
        failure: createFailure('BAD_REQUEST', 'Missing workflow runtime authorization'),
        rejectionReason: 'authorization_invalid',
      };
    }
    if (this.runtimeAuthorization !== undefined && !(this.registration && this.hasFactoryGrant())) {
      return {
        type: 'failure',
        failure: createFailure('BAD_REQUEST', 'Runtime authorization already installed'),
        rejectionReason: 'authorization_already_installed',
      };
    }
    let secret: string | undefined;
    let secretFailure: SecretReadFailure | undefined;
    try {
      secret = await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx);
    } catch (error) {
      secretFailure = secretReadFailure(error) ?? { reason: 'unclassified', retryable: false };
    }
    if (!secret) {
      return {
        type: 'failure',
        failure: createFailure('INTERNAL', SESSION_AUTHORIZATION_UNAVAILABLE_MESSAGE),
        // A registration rejection always answers 500 here; the classified read travels
        // separately, so retryability is not encoded in the rejection reason.
        rejectionReason: 'authorization_unavailable',
        secretFailure: secretFailure ?? { reason: 'empty', retryable: false },
      };
    }
    let authorization: RuntimeAuthorization;
    try {
      authorization = await unsealRuntimeAuthorization(seal, secret, {
        resourceKind: 'cloud-agent-next',
        resourceId: metadata.identity.sessionId,
        userId: metadata.identity.userId,
        organizationId: metadata.identity.orgId,
      });
      if (
        !matchesFactoryGrant(metadata, authorization) ||
        (this.hasFactoryGrant() && !this.storedFactoryAuthorization()) ||
        (metadata.auth.factoryGrantId !== undefined &&
          !(await validFactoryRuntimeTokens(metadata.auth, authorization, secret)))
      ) {
        throw new Error('Workflow runtime authorization mismatch');
      }
    } catch {
      return {
        type: 'failure',
        failure: createFailure('BAD_REQUEST', 'Invalid runtime authorization'),
        rejectionReason: 'authorization_invalid',
      };
    }
    if (authorization.state !== 'active') {
      return {
        type: 'failure',
        failure: createFailure('BAD_REQUEST', 'Runtime authorization revoked'),
        rejectionReason: 'authorization_revoked',
      };
    }
    return { type: 'ok', authorization };
  }

  async getWakeup(): Promise<CloudWakeup | null> {
    await this.initialized;
    return this.registration === null || !this.cloudWakeupEnabled() ? null : this.wakeups.latest();
  }

  private cloudWakeupEnabled(): boolean {
    return (
      !this.hasFactoryGrant() && isCloudWakeupEnabledForOrg(this.env, this.metadata?.identity.orgId)
    );
  }

  async changeWakeup(
    input: CloudWakeupCommand,
    scope?: {
      sandboxId: string;
      kiloSessionId: string;
      directory: string;
      capability: 'snapshot' | 'stay-awake';
    }
  ): Promise<CloudWakeupReply> {
    await this.initialized;
    const command = cloudWakeupCommandSchema.parse(input);
    return this.enqueue('changeWakeup', async () => {
      if (this.registration === null || (scope && !this.runtimeProxyScopeMatches(scope))) {
        logControlDiagnostic('cloud_wakeup_rejected', {
          sessionId: this.sessionId,
          reason: this.registration === null ? 'unregistered_chat' : 'scope_mismatch',
        });
        return { ok: false, error: 'Cloud wakeups require an active workspace chat.' };
      }
      let result: CloudWakeupReply;
      if (command.action === 'schedule') {
        if (!this.cloudWakeupEnabled()) {
          logControlDiagnostic('cloud_wakeup_rejected', {
            sessionId: this.sessionId,
            reason: 'organization_disabled',
          });
          return { ok: false, error: 'Cloud wakeups are not enabled for this chat.' };
        }
        if (scope === undefined) {
          logControlDiagnostic('cloud_wakeup_rejected', {
            sessionId: this.sessionId,
            reason: 'missing_runtime_scope',
          });
          return { ok: false, error: 'Schedule wakeups from the workspace chat.' };
        }
        result = this.wakeups.schedule(
          command,
          Date.now(),
          await this.wakeupAuthorizationExpiry(),
          scope.capability
        );
      } else {
        result = this.wakeups.cancel(command.id);
      }
      if (result.ok) {
        await this.armAlarm();
        if (result.wakeup.state === 'cancelled') this.publishWakeupEnd(result.wakeup.id);
        this.publishWakeupState();
      }
      return result;
    });
  }

  /**
   * A wakeup read trigger for the browser: the authorized `getWakeup` returns
   * the current wakeup or a null bar, including a prompt the frame never has.
   */
  private publishWakeupState(): void {
    if (this.registration === null) return;
    this.liveState.publishWakeup();
  }

  private async wakeupAuthorizationExpiry(): Promise<number | null> {
    const { data: authorization } = RuntimeAuthorizationSchema.safeParse(
      await this.ctx.storage.get(RUNTIME_AUTHORIZATION_KEY)
    );
    const expiresAt =
      authorization?.state === 'active' ? Date.parse(authorization.delegationExpiresAt) : NaN;
    return Number.isFinite(expiresAt) ? expiresAt : null;
  }

  private publishWakeupEnd(id: string): void {
    const peer = this.sandboxPeer();
    const ended = peer?.endWakeup?.(this.sessionId, id);
    if (!ended) return;
    this.ctx.waitUntil(
      ended.catch(() => {
        logControlDiagnostic('cloud_wakeup_end_failed', { sessionId: this.sessionId, id }, 'warn');
      })
    );
  }

  async send(
    intent: ControlPlanePromptPayload,
    traceContext?: CallbackQueueTraceContext
  ): Promise<ControlPlaneSendResult> {
    await this.initialized;
    if (this.registration === null) return { type: 'session-not-found' };
    const parsed = controlPlanePromptPayloadSchema.parse(intent);
    const trace = parseCallbackTraceContext(traceContext);
    return this.enqueue('send', async () => {
      // A delete queued ahead of this task made the session not-found; do not
      // persist a queued row against wiped storage.
      if (this.registration === null) return { type: 'session-not-found' };
      if (await this.isBotStopped()) {
        return { type: 'bot-runtime-stopped' };
      }
      const admitted = await this.admitMessage(
        await this.withSessionCallbackContext(parsed),
        trace
      );
      return admitted === 'queue-full' ? { type: 'queue-full' } : { type: 'ok' };
    });
  }

  async claimFactoryMessage(input: z.infer<typeof factoryOperationSchema>) {
    await this.initialized;
    const { grantId, keyHash, intentHash } = factoryOperationSchema.parse(input);
    return this.enqueue('claimFactoryMessage', async () => {
      if (this.registration === null || this.metadata?.auth.factoryGrantId !== grantId)
        return { type: 'not_found' } as const;
      const storage = this.ctx.storage.kv;
      const receipt = factoryOperationReceipt(storage, keyHash);
      if (receipt && (receipt.kind !== 'message' || receipt.intentHash !== intentHash))
        return { type: 'conflict' } as const;
      const messageId = receipt?.messageId ?? createMessageId();
      if (!receipt)
        storeFactoryOperation(storage, keyHash, { kind: 'message', intentHash, messageId });
      return {
        type: 'message',
        messageId,
        admitted: this.messages.some(message => message.messageId === messageId),
      } as const;
    });
  }

  /**
   * Gives an interactive chat the server-signed values it needs to route a
   * child callback back to itself. The token is derived from the session's
   * immutable identity, so a retry and a replay produce the same context.
   */
  private async withSessionCallbackContext(
    intent: ControlPlanePromptPayload
  ): Promise<ControlPlanePromptPayload> {
    if (intent.turn.type !== 'prompt') return intent;
    const context = sessionCallbackContext(this.metadata);
    return context === undefined ? intent : { ...intent, context };
  }

  /**
   * The one admission path: confirm an old preparing owner before fresh work,
   * append it `queued`, then deliver or prepare. `send` and the settled-answer
   * fallback share it so an answer continues exactly like a sent message. It
   * reports `queueMessage`'s refusal of a new message over the queued bound; the
   * reducer owns the count and `admitMessage` does not re-derive it.
   */
  private async admitMessage(
    parsed: ControlPlanePromptPayload,
    traceContext?: CallbackQueueTraceContext
  ): Promise<'ok' | 'queue-full'> {
    const now = Date.now();
    let reduction = queueMessage(this.messages, parsed, now);
    if (reduction.rejected === 'queue-full') return 'queue-full';
    const pass = this.transportPass();
    if (
      reduction.changed.length > 0 &&
      this.route.state === 'preparing' &&
      this.messages.some(message => message.state === 'queued')
    ) {
      const view = await this.readSandboxView(pass);
      if (view?.state === 'failed' && view.attemptId === this.currentAttemptId()) {
        await this.applyView(view, pass);
      }
      // Reconciliation can cancel queued work; rebuild against the current set.
      reduction = queueMessage(this.messages, parsed, now);
      if (reduction.rejected === 'queue-full') return 'queue-full';
    }
    if (reduction.changed.length > 0) {
      const admitted = reduction.changed.find(message => message.messageId === parsed.messageId);
      const { queuedEvents, clearedStatus } = await this.ctx.storage.transaction(async () => {
        await this.persistMessages(reduction.changed);
        this.ensureReportAnchor(reduction.changed[0]);
        if (traceContext !== undefined && admitted !== undefined) {
          storeMessageCallbackTrace(this.ctx.storage, admitted.messageId, traceContext);
        }
        // A stored clear, not a deleted row, so a cursor reader also sees the failure end.
        const clearedStatus =
          this.readRetainedTransportFailure() === null
            ? null
            : this.persistSynthetic('cloud.status', { cloudStatus: null }, CLOUD_STATUS_ENTITY_ID);
        return {
          queuedEvents: reduction.changed.map(message => this.persistQueuedEvent(message)),
          clearedStatus,
        };
      });
      this.messages = reduction.messages;
      if (clearedStatus !== null) this.broadcast(clearedStatus);
      for (const event of queuedEvents) this.broadcast(event);
      if (this.messages.length === 1 && this.metadata !== null && !this.hasFactoryGrant()) {
        this.ctx.waitUntil(generateSessionTitle(this.env, this.metadata, parsed.turn, this.ctx));
      }
    }
    await this.armAlarm();
    if (!this.messages.some(message => message.state === 'queued')) return 'ok';
    if (this.route.state === 'ready') {
      await this.persistQueuedContainer(this.route.container);
      await this.deliverQueued(pass);
    } else {
      const view = await this.prepareSandbox(pass);
      if (view !== null) await this.applyView(view, pass);
    }
    await this.armAlarm();
    return 'ok';
  }

  async stop(): Promise<{ interrupted: boolean } | { state: 'workspace-stop-retry' }> {
    await this.initialized;
    return this.enqueue('stop', async () => {
      const botLaunch =
        this.metadata?.auth.botRuntime === true ||
        (this.registration === null && (await this.botRuntime.hasReservation()));
      return botLaunch ? this.stopBotRuntime() : this.stopRegisteredWork();
    });
  }

  /**
   * Interrupts only the turn that is executing now. Later queued messages stay queued, so an
   * operator can stop one bad turn without cancelling the work behind it. A chat with nothing
   * accepted answers `interrupted: false` and changes nothing.
   */
  async interrupt(): Promise<{ interrupted: boolean }> {
    await this.initialized;
    return this.enqueue('interrupt', async () => {
      if (this.registration === null) return { interrupted: false };
      return { interrupted: await this.interruptAccepted() };
    });
  }

  /**
   * Cancels every open message of this chat without touching the workspace it shares: queued
   * messages are dropped and the executing turn is aborted. It runs as one queued operation, so a
   * message sent meanwhile is either dropped with the rest or queued after the stop.
   */
  async stopMessages(): Promise<{ dropped: number; interrupted: boolean }> {
    await this.initialized;
    return this.enqueue('stopMessages', async () => {
      if (this.registration === null) return { dropped: 0, interrupted: false };
      const queued = this.messages
        .filter(message => message.state === 'queued')
        .map(message => message.messageId);
      if (queued.length > 0) await this.settleMessages(queued, 'cancelled', 'interrupted');
      return { dropped: queued.length, interrupted: await this.interruptAccepted() };
    });
  }

  async stopFactoryMessages(input: z.infer<typeof factoryOperationSchema>) {
    await this.initialized;
    const { grantId, keyHash, intentHash } = factoryOperationSchema.parse(input);
    return this.enqueue('stopFactoryMessages', async () => {
      if (this.registration === null || this.metadata?.auth.factoryGrantId !== grantId)
        return { type: 'not_found' } as const;
      const storage = this.ctx.storage.kv;
      const receipt = factoryOperationReceipt(storage, keyHash);
      if (receipt && (receipt.kind !== 'stop' || receipt.intentHash !== intentHash))
        return { type: 'conflict' } as const;
      const open = openMessages(this.messages);
      const stop = receipt ?? {
        kind: 'stop' as const,
        intentHash,
        messageIds: open.map(message => message.messageId),
        dropped: open.filter(message => message.state === 'queued').length,
        interrupted: open.some(message => message.state === 'accepted'),
      };
      if (!receipt) storeFactoryOperation(storage, keyHash, stop);
      const ids = new Set(stop.messageIds);
      const cancelled = open.filter(message => ids.has(message.messageId));
      const abort = cancelled.some(message => message.state === 'accepted');
      if (abort) {
        this.worktreeChanges.markInterrupted();
        await this.clearPendingInteractions();
      }
      if (cancelled.length > 0)
        await this.settleMessages(
          cancelled.map(message => message.messageId),
          'cancelled',
          'interrupted'
        );
      if (abort) await this.abortTurn();
      return { type: 'stopped', dropped: stop.dropped, interrupted: stop.interrupted } as const;
    });
  }

  /** Cancels the executing turn and aborts it on the wrapper; false when nothing was executing. */
  private async interruptAccepted(): Promise<boolean> {
    const accepted = this.messages
      .filter(message => message.state === 'accepted')
      .map(message => message.messageId);
    if (accepted.length === 0) return false;
    this.worktreeChanges.markInterrupted();
    await this.settleMessages(accepted, 'cancelled', 'interrupted');
    await this.abortTurn();
    return true;
  }

  private async abortTurn(peer = this.sandboxPeer()): Promise<void> {
    if (peer !== null) {
      try {
        const pass = this.transportPass();
        const capability = this.sandboxCapability('abort');
        await withCallScope({ deadlineAt: pass.deadlineAt }, () =>
          (this.sandboxPeer(pass.deadlineAt) ?? peer).abort(
            { sessionId: this.sessionId },
            ...capability
          )
        );
      } catch {
        // Abort is best effort; the cancelled message and the wrapper's own turn close stand.
      }
    }
  }

  private async stopBotRuntime(): Promise<
    { interrupted: boolean } | { state: 'workspace-stop-retry' }
  > {
    let interrupted = false;
    const stopped = await this.botRuntime.stop(async workspaceCancellationPending => {
      const result = await this.stopRegisteredWork({ workspaceCancellationPending });
      if ('state' in result) return false;
      interrupted = result.interrupted;
      return true;
    });
    if (stopped === 'retry') return { state: 'workspace-stop-retry' };
    return { interrupted: interrupted || stopped === 'completed-retry' };
  }

  private async stopRegisteredWork(bot?: {
    workspaceCancellationPending: boolean;
  }): Promise<{ interrupted: boolean } | { state: 'workspace-stop-retry' }> {
    if (this.registration === null) return { interrupted: false };
    const open = openMessages(this.messages).map(m => m.messageId);
    this.worktreeChanges.markInterrupted();
    // Bot Stop is terminal even while remote revocation is pending.
    if (bot) await this.settleMessages(open, 'cancelled', 'interrupted');
    const peer = this.sandboxPeer();
    const pass = this.transportPass();
    const status = await this.readSandboxStatus(peer, pass);
    if (status !== null && status.workspaceStopEpoch > this.workspaceStop.epoch) {
      const localAttempt = this.route.state === 'unknown' ? undefined : this.route.attemptId;
      const authoritativeRetired =
        localAttempt !== undefined &&
        (status.view.state === 'unknown' || status.view.attemptId !== localAttempt);
      // The route the status names survived the Stop: it keeps its attempt and grant.
      await this.settleWorkspaceStop(
        status.workspaceStopEpoch,
        status.workspaceStopAt,
        authoritativeRetired ? localAttempt : undefined,
        status.view.state === 'unknown' ? undefined : status.view.attemptId
      );
      const newerWork =
        this.route.state === 'preparing' ||
        status.workspacePreparing ||
        openMessages(this.messages).some(message => message.createdAt > status.workspaceStopAt);
      if (!newerWork && !bot?.workspaceCancellationPending) {
        return { interrupted: open.length > 0 };
      }
    }
    const workspacePreparing =
      bot?.workspaceCancellationPending ||
      this.route.state === 'preparing' ||
      status?.workspacePreparing === true;
    if (workspacePreparing) {
      if (bot && !bot.workspaceCancellationPending) {
        // The Sandbox may publish a Stop epoch before physical cancellation is confirmed.
        await this.botRuntime.recordPendingWorkspaceCancellation();
      }
      const requestedAt = Math.max(Date.now(), this.workspaceStop.at + 1);
      const current = openMessages(this.messages).map(message => message.messageId);
      let result: ControlPlaneCancelWorkspaceResult;
      const rpcPass = this.transportPass();
      try {
        if (peer === null) throw new Error('Sandbox unavailable');
        result = await withCallScope({ deadlineAt: rpcPass.deadlineAt }, () =>
          (this.sandboxPeer(rpcPass.deadlineAt) ?? peer).cancelWorkspace({
            sessionId: this.sessionId,
            requestedAt,
          })
        );
      } catch {
        return { state: 'workspace-stop-retry' };
      }
      await this.settleWorkspaceStop(
        result.stopEpoch,
        result.stopAt,
        this.route.state === 'unknown' ? undefined : this.route.attemptId
      );
      return { interrupted: open.length > 0 || current.length > 0 };
    }
    if (!bot) await this.settleMessages(open, 'cancelled', 'interrupted');
    await this.abortTurn(peer);
    return { interrupted: open.length > 0 };
  }

  private async isBotStopped(): Promise<boolean> {
    return this.metadata?.auth.botRuntime === true && (await this.botRuntime.isStopped());
  }

  private async readSandboxStatus(
    peer: ControlPlaneSandboxPeer | null,
    pass: TransportPass
  ): Promise<ControlPlaneStatusResult | null> {
    if (peer === null) return null;
    try {
      return await withCallScope({ deadlineAt: pass.deadlineAt }, () =>
        (this.sandboxPeer(pass.deadlineAt) ?? peer).status({ sessionId: this.sessionId })
      );
    } catch {
      return null;
    }
  }

  /**
   * Cancel work created before the Stop; work created after it is new intent.
   * Duplicate or older notification epochs are ignored.
   */
  private async settleWorkspaceStop(
    stopEpoch: number,
    stopAt: number,
    retiredAttemptId?: string,
    survivingAttemptId?: string
  ): Promise<boolean> {
    if (stopEpoch <= this.workspaceStop.epoch) {
      // A replay, or a later notice naming the attempt, finishes whatever is still open. Only a
      // named attempt is closed here: an unnamed replay must not close a newer attempt.
      const replayed =
        retiredAttemptId === undefined
          ? null
          : await sandboxStateAfterStop(this.ctx.storage, retiredAttemptId, Date.now());
      if (replayed !== null) await this.ctx.storage.put(replayed.key, replayed.value);
      await this.retireSandboxGrantsNow(false);
      return false;
    }
    // The stop's C5 transition: its attempt (or, unnamed, the current one) closes, and that
    // attempt's grant becomes an owed end.
    const sandbox = await sandboxStateAfterStop(
      this.ctx.storage,
      retiredAttemptId,
      Date.now(),
      survivingAttemptId
    );
    const newerIntent = openMessages(this.messages).some(message => message.createdAt > stopAt);
    this.workspaceStop = {
      epoch: stopEpoch,
      at: Math.max(this.workspaceStop.at, stopAt),
      attempts: this.workspaceStop.attempts,
    };
    // The stop epoch, the closed attempt and the grant end it owes are written together.
    await this.ctx.storage.put({
      [WORKSPACE_STOP_STATE_KEY]: this.workspaceStop,
      ...(sandbox === null ? {} : { [sandbox.key]: sandbox.value }),
    });
    const cancel = openMessages(this.messages)
      .filter(message => message.createdAt <= stopAt)
      .map(message => message.messageId);
    if (cancel.length > 0) await this.settleMessages(cancel, 'cancelled', 'interrupted');
    // The stopped attempt's grant ends even when newer work will prepare another one.
    await this.retireSandboxGrantsNow(false);
    if (newerIntent) {
      await this.armAlarm();
      return true;
    }
    await this.settleCancelledRoute(retiredAttemptId);
    return true;
  }

  /**
   * The session is a bot runtime exactly when its stored reservation and lease match its
   * registered identity, as registration itself checks. The metadata flag takes no part.
   */
  private async isReservedBot(): Promise<boolean> {
    const metadata = this.metadata;
    if (metadata === null) return false;
    const bot = await this.botRuntime.read();
    return (
      bot !== null &&
      metadata.identity.sessionId === this.sessionId &&
      bot.reservation.binding.subject === metadata.identity.userId &&
      bot.reservation.binding.organizationId === (metadata.identity.orgId ?? null) &&
      bot.reservation.kiloSessionId === metadata.auth.kiloSessionId &&
      bot.reservation.initialMessageId === metadata.initialMessage?.id
    );
  }

  /**
   * The handle issuer by runtime kind, never as a fallback: the selected UTS issuer serves user
   * runtimes through their sandbox grant, and a reserved bot keeps its lease-backed handle.
   */
  private async runtimeHandleIssuer(): Promise<'legacy' | 'uts' | null> {
    const deployment = resolveRuntimeHandleIssuer(this.env.RUNTIME_HANDLE_ISSUER);
    // An invalid RUNTIME_HANDLE_ISSUER denies issuance and verification for every runtime kind.
    if (deployment === null) return null;
    if (await this.isReservedBot()) return 'legacy';
    // Delegated-runtime handles have no sandbox grant yet; verify with the matched Worker issuer.
    if ((await this.readUtsRuntimeDelegation()) !== undefined) return 'legacy';
    return (await this.sandboxGrantSelected()) ? 'uts' : 'legacy';
  }

  /** C5 serves user runtimes; a reserved bot has no runtime authorization and keeps its lease. */
  private async sandboxGrantSelected(): Promise<boolean> {
    const issuer = resolveRuntimeHandleIssuer(this.env.RUNTIME_HANDLE_ISSUER);
    // An unset or explicit `legacy` issuer keeps the Worker handle; any other value is a
    // misconfiguration and must not silently fall back to a legacy issuance.
    if (issuer === null) throw new Error('RUNTIME_HANDLE_ISSUER has an invalid value');
    return issuer === 'uts' && sandboxGrantSelected(this.env) && !(await this.isReservedBot());
  }

  private async sandboxGrantScope(destination: RuntimeTokenDestination | undefined) {
    return (await this.sandboxGrantSelected()) ? sandboxGrantScope(this.env, destination) : null;
  }

  /** Ends superseded (or with `all`, every) sandbox grant; pending ends retry from the alarm. */
  private async retireSandboxGrantsNow(all: boolean): Promise<number | null> {
    const sessionId = this.sessionId;
    invalidateUtsRuntimeHandleVerificationCache({ sessionId });
    let retryAt: number | null;
    try {
      retryAt = await retireSandboxGrants({
        env: this.env,
        ctx: this.ctx,
        storage: this.ctx.storage,
        all,
      });
    } finally {
      // A verification started while retirement was in flight observed the pre-retirement state,
      // and a partially retired grant must not leave cached handles valid.
      invalidateUtsRuntimeHandleVerificationCache({ sessionId });
    }
    if (retryAt !== null) await this.armAlarm();
    return retryAt;
  }

  private async rememberStoppedAttempt(attemptId: string): Promise<void> {
    if (this.workspaceStop.attempts.includes(attemptId)) return;
    this.workspaceStop = {
      ...this.workspaceStop,
      attempts: [...this.workspaceStop.attempts, attemptId].slice(-WORKSPACE_STOPPED_ATTEMPTS_MAX),
    };
    await this.ctx.storage.put(WORKSPACE_STOP_STATE_KEY, this.workspaceStop);
  }

  private async settleCancelledRoute(retiredAttemptId?: string): Promise<void> {
    if (retiredAttemptId !== undefined) await this.rememberStoppedAttempt(retiredAttemptId);
    if (this.route.state === 'preparing') {
      this.finalizeAttempt(this.route.attemptId, {
        status: 'failed',
        safeError: 'preparation_cancelled',
      });
    }
    this.finishWorktreePreparation();
    this.route = { state: 'unknown' };
    await this.ctx.storage.put(ROUTE_KEY, this.route);
    await this.clearPendingInteractions();
    await this.clearTransportRecovery();
    this.emitCloudStatus({ type: 'error', message: 'preparation_cancelled' });
    await this.armAlarm();
  }

  async onWorkspaceStopped(payload: ControlPlaneWorkspaceStoppedPayload): Promise<void> {
    await this.initialized;
    if (this.registration === null) return;
    const parsed = controlPlaneWorkspaceStoppedPayloadSchema.parse(payload);
    await this.enqueue('onWorkspaceStopped', async () => {
      if (this.registration === null) return;
      await this.settleWorkspaceStop(parsed.stopEpoch, parsed.requestedAt, parsed.attemptId);
    });
  }

  /**
   * A wrapper restart replaced the ready attempt `lostAttemptId` with `view`'s attempt. The
   * Sandbox DO calls this before it dispatches the new attempt, so the attempt is current here
   * before its first handle request. It never calls back into the Sandbox DO.
   */
  async onRestartedAttempt(input: {
    lostAttemptId: string;
    view: ControlPlaneRouteView;
    /** This session's stop epoch as the Sandbox DO saw it when it published the attempt. */
    stopEpoch: number;
  }): Promise<void> {
    await this.initialized;
    if (this.registration === null) return;
    const view = controlPlaneRouteViewSchema.parse(input.view);
    if (view.state === 'unknown') return;
    await this.enqueue('onRestartedAttempt', async () => {
      if (this.registration === null) return;
      // Any Stop settled since the Sandbox DO published the attempt refuses it.
      if (this.workspaceStop.epoch !== input.stopEpoch) return;
      const current = this.currentAttemptId();
      if (current !== null && current !== input.lostAttemptId) return;
      await this.persistRoute(view);
    });
  }

  async cancelQueuedMessage(messageId: string): Promise<{ dropped: boolean }> {
    await this.initialized;
    if (this.registration === null) return { dropped: false };
    return this.enqueue('cancelQueuedMessage', async () => {
      const message = this.messages.find(item => item.messageId === messageId);
      if (message === undefined || message.state !== 'queued') return { dropped: false };
      await this.settleMessages([messageId], 'cancelled', 'interrupted');
      return { dropped: true };
    });
  }

  async answer(payload: ControlPlaneAnswerPayload): Promise<ControlPlaneAnswerResult> {
    await this.initialized;
    if (this.metadata === null) return 'not_found';
    if (this.registration === null) return 'not_connected';
    const parsed = controlPlaneAnswerPayloadSchema.parse(payload);
    return this.enqueue('answer', async () => {
      if (await this.isBotStopped()) return 'not_connected';
      const target = pendingInteractionTarget(parsed.reply);
      if (!this.hasPendingInteraction(target.collection, target.id)) return 'not_connected';
      // A live turn takes the answer directly (spec §5). The route is named by
      // this DO, never by the caller, so a wrong id cannot reach a sibling.
      if (this.messages.some(message => message.state === 'accepted')) {
        const forwarded = await this.forwardToLiveTurn(parsed.reply);
        if (forwarded === 'sent') return 'sent';
        // The forward resolves the interaction only when it succeeds, so a
        // refusal while the interaction still waits is retryable, exactly as
        // `admitAnswerContinuation` reports it.
        return this.hasPendingInteraction(target.collection, target.id) ? 'retry' : 'not_connected';
      }
      // The asking turn already settled: the answer would become a new message
      // that continues the chat (spec §5). A new message costs a turn, so this
      // call only builds the intent; the Worker runs the same balance and model
      // preflight every prompt mutation runs, then admits it through
      // `admitAnswerContinuation`. Only a question/permission this session still
      // waits on may do so, so a retry, an unknown id or an already-answered one
      // cannot admit another turn.
      //
      // A reply with no text is its own result. It queues nothing, so capacity
      // cannot be the cause, and the interaction still waits, so it is not the
      // terminal refusal. The user can send a different reply instead.
      if (answerPromptText(parsed.reply) === null) return 'invalid';
      const intent = answerMessageIntent(
        this.messages,
        parsed.reply,
        createMessageId(),
        this.metadata?.agent?.model
      );
      if (intent === null) return 'not_connected';
      // A session that cannot queue the new turn refuses it for capacity here,
      // before the caller reads the payer balance, so the retryable capacity
      // error is what the user sees rather than a payment error.
      if (queuedBoundReached(this.messages)) return { result: 'queue-full' };
      return { result: 'continuation', intent };
    });
  }

  async answerFactoryQuestion(input: {
    operation: z.infer<typeof factoryOperationSchema>;
    reply: z.infer<typeof factoryQuestionReplySchema>;
  }) {
    await this.initialized;
    const { grantId, keyHash, intentHash } = factoryOperationSchema.parse(input.operation);
    const reply = factoryQuestionReplySchema.parse(input.reply);
    const { questionId, action } = reply;
    return this.enqueue('answerFactoryQuestion', async () => {
      if (this.registration === null || this.metadata?.auth.factoryGrantId !== grantId)
        return 'not_found' as const;
      const grant = await this.currentFactoryGrant();
      if (grant === 'unavailable') return 'unavailable' as const;
      if (grant === 'denied') {
        await this.denyFactoryWork();
        return 'denied' as const;
      }
      const storage = this.ctx.storage.kv;
      const operation = factoryOperationReceipt(storage, keyHash);
      if (operation && (operation.kind !== 'question' || operation.intentHash !== intentHash))
        return 'conflict' as const;
      const receipt = factoryQuestionReceipt(storage, questionId);
      if (receipt?.state === 'settled')
        return receipt.keyHash === keyHash ? ('settled' as const) : ('already_settled' as const);
      if (receipt?.state === 'closed') return 'already_settled' as const;
      if (receipt?.state === 'stale' || receipt?.state === 'abandoned' || this.factoryTermination())
        return 'stale' as const;

      const questions = factoryQuestions(
        this.pendingInteractions?.questions ?? [],
        this.registration.spec.kiloSessionId
      );
      if (!questions.some(question => question.id === questionId))
        return receipt ? ('stale' as const) : ('not_found' as const);
      if (!receipt) return 'stale' as const;
      const active = oldestOpenMessage(this.messages, 'accepted');
      if (!active) return 'stale' as const;
      if (this.route.state !== 'ready') return 'unavailable' as const;
      const attemptId = this.route.attemptId;
      const allocationId = this.route.container?.allocationId;
      if (allocationId === undefined) return 'unavailable' as const;
      if (receipt.messageId !== active.messageId || receipt.attemptId !== attemptId)
        return 'stale' as const;
      if ('keyHash' in receipt) {
        if (receipt.keyHash !== keyHash) return 'in_progress' as const;
        if (receipt.retryAt > Date.now()) {
          return receipt.state === 'accepted' ? ('accepted' as const) : ('unavailable' as const);
        }
      }
      const peer = this.sandboxPeer();
      if (peer === null) return 'unavailable' as const;
      const claim = {
        keyHash,
        messageId: active.messageId,
        attemptId,
        action,
        retryAt: Date.now() + 5_000,
      };
      this.ctx.storage.transactionSync(() => {
        storeFactoryOperation(storage, keyHash, { kind: 'question', intentHash });
        storeFactoryQuestion(storage, questionId, { ...claim, state: 'dispatching' });
      });
      try {
        if (
          (await peer.answer(
            {
              sessionId: this.sessionId,
              reply,
              factory: { grantId, attemptId, allocationId },
            },
            ...this.sandboxCapability('answer')
          )) !== 'sent'
        )
          return 'unavailable' as const;
      } catch {
        return 'unavailable' as const;
      }
      storeFactoryQuestion(storage, questionId, { ...claim, state: 'accepted' });
      return 'accepted' as const;
    });
  }

  /**
   * Admits the continuation a settled answer preflighted. The caller returns the
   * exact intent `answer` produced; this call rebuilds it from the session's
   * current state and refuses when the two differ, so the admitted turn is always
   * the one that passed the preflight.
   *
   * The admitting call resolves its interaction, so a message that already exists
   * for this id proves that interaction was resolved. When the reply still names
   * a pending interaction of the same kind, that is a different interaction whose
   * rendered text happens to match, and the replay is refused rather than
   * resolving it. A live turn that appeared after the preflight takes the reply
   * through the wrapper, exactly like a live answer. A queue that filled after
   * the preflight refuses the continuation for capacity and keeps the
   * interaction pending.
   *
   * A refusal only proves the reply is dead when the session no longer waits on
   * the interaction or the caller's own reply disagrees with the intent it sent;
   * a session that merely moved on (newer last turn, or a live forward that
   * nothing took) reports `retry`, because the same reply is still admissible
   * once the session settles again.
   */
  async admitAnswerContinuation(
    payload: ControlPlaneAdmitAnswerPayload,
    traceContext?: CallbackQueueTraceContext
  ): Promise<ControlPlaneContinuationAdmissionResult> {
    await this.initialized;
    if (this.registration === null) return 'not_connected';
    const parsed = controlPlaneAdmitAnswerPayloadSchema.parse(payload);
    const trace = parseCallbackTraceContext(traceContext);
    return this.enqueue('admitAnswerContinuation', async () => {
      if (await this.isBotStopped()) {
        return 'not_connected';
      }
      const target = pendingInteractionTarget(parsed.reply);
      const pending = this.hasPendingInteraction(target.collection, target.id);
      const existing = this.messages.find(message => message.messageId === parsed.intent.messageId);
      if (existing !== undefined) {
        if (!sameContinuationIntent(existing.intent, parsed.intent)) return 'not_connected';
        return pending ? 'not_connected' : 'sent';
      }
      if (!pending) return 'not_connected';
      const rebuilt = answerMessageIntent(
        this.messages,
        parsed.reply,
        parsed.intent.messageId,
        this.metadata?.agent?.model
      );
      if (rebuilt === null) return 'not_connected';
      if (!sameContinuationIntent(rebuilt, parsed.intent)) {
        // The session's last turn changed since `answer` built this intent (a
        // prompt with a different model queued from another tab, a newer
        // finalization). When the caller's reply still renders the text it
        // preflighted, the caller is consistent and only the session moved on:
        // the interaction is still pending, so the same reply can be admitted
        // once the session settles again instead of reading as gone.
        return answerPromptText(parsed.reply) === parsed.intent.turn.prompt
          ? 'retry'
          : 'not_connected';
      }
      if (this.messages.some(message => message.state === 'accepted')) {
        const forwarded = await this.forwardToLiveTurn(parsed.reply);
        if (forwarded !== 'not_connected') return forwarded;
        // The live turn did not take the reply, but the interaction is still
        // pending, so this refusal is retryable rather than terminal. A forward
        // that resolved the interaction reports `sent` above.
        return this.hasPendingInteraction(target.collection, target.id) ? 'retry' : 'not_connected';
      }
      // Same callback context `send` injects, so a subagent the continuation
      // spawns can route its completion back to this chat.
      const admitted = await this.admitMessage(
        await this.withSessionCallbackContext(admittedPayload(parsed.intent)),
        trace
      );
      if (admitted === 'queue-full') return 'queue-full';
      await this.resolvePendingInteraction(parsed.reply);
      return 'sent';
    });
  }

  /**
   * Hands a reply to the live turn that now owns it (spec §5). It only reports
   * whether the route took the reply; the caller decides whether a failure is
   * retryable, because the caller knows the interaction it named.
   *
   * A refusal is reported as retryable, so a reply that can never be delivered
   * would otherwise show up only as repeated client retries. Each failure is
   * logged once here, with the interaction it named and the cause; the reply
   * text is never logged.
   */
  private async forwardToLiveTurn(
    reply: ControlPlaneAnswerReply
  ): Promise<'sent' | 'not_connected'> {
    if (this.hasFactoryGrant() && !(await this.allowFactoryWork())) return 'not_connected';
    const target = pendingInteractionTarget(reply);
    const logRefusal = (reason: 'no_peer' | 'rpc_failed' | 'refused', error?: unknown) => {
      logger
        .withFields({
          sessionId: this.sessionId,
          interaction: `${target.collection}:${target.id}`,
          forwardReason: reason,
          ...(error === undefined
            ? {}
            : {
                errorName: error instanceof Error ? error.name : typeof error,
                error: errorMessage(error),
              }),
        })
        .warn('Live answer forward was not taken');
    };
    const peer = this.sandboxPeer();
    if (peer === null) {
      logRefusal('no_peer');
      return 'not_connected';
    }
    let result: ControlPlaneAnswerResult;
    try {
      result = await peer.answer(
        { sessionId: this.sessionId, reply },
        ...this.sandboxCapability('answer')
      );
    } catch (error) {
      logRefusal('rpc_failed', error);
      return 'not_connected';
    }
    // The Sandbox DO only answers a live turn, so it cannot report capacity or
    // build a continuation.
    if (result !== 'sent') {
      logRefusal('refused');
      return 'not_connected';
    }
    await this.resolvePendingInteraction(reply);
    return 'sent';
  }

  /**
   * Worker-facing live native read (spec §10). The route identity comes from
   * this DO's own registration, never from the caller, so a request cannot name
   * a sibling session or a stale runtime. A route that is not ready returns
   * `runtime_offline`, which callers can tell apart from the Sandbox DO's
   * transient `not_ready` wrapper failures, without preparing or waking the
   * sandbox. The Sandbox DO binds the request to the current wrapper socket as
   * the generation fence.
   */
  async kiloRequest(operation: ControlPlaneNativeOperation): Promise<ControlPlaneControlResult> {
    await this.initialized;
    const parsed = controlPlaneNativeOperationSchema.parse(operation);
    if (this.registration === null) {
      return {
        ok: false,
        error: { code: 'not_found', message: 'Session not found', retryable: false },
      };
    }
    if (this.route.state !== 'ready') {
      return {
        ok: false,
        error: { code: 'runtime_offline', message: 'Live runtime is not ready', retryable: true },
      };
    }
    const peer = this.sandboxPeer();
    if (peer === null) {
      return {
        ok: false,
        error: { code: 'runtime_offline', message: 'Sandbox is not available', retryable: true },
      };
    }
    const upstreamBranch = this.metadata?.repository?.upstreamBranch;
    return peer.kiloRequest({
      session: {
        sessionId: this.sessionId,
        kiloSessionId: this.registration.spec.kiloSessionId,
        directory: this.registration.spec.directory,
      },
      operation:
        parsed.name === 'session.diff'
          ? {
              name: 'session.diff',
              ...(upstreamBranch === undefined || upstreamBranch.startsWith('refs/')
                ? {}
                : { baseRef: `refs/remotes/origin/${upstreamBranch}` }),
            }
          : parsed,
    });
  }

  /**
   * Native attach snapshot for the per-user Kilo facade (spec §10). Returns the
   * durable event log from the client's cursor, then the materialized
   * message/part rows, so the result is complete through `fence`. It never
   * wakes compute: it reads only this DO's storage. A transcript that cannot
   * fit one page continues from an exclusive row cursor in the current phase.
   */
  async nativeSnapshot(input: {
    fromId?: number;
    kiloSessionId: string;
    continuation?: NativeSnapshotCursor;
  }): Promise<NativeSnapshot> {
    await this.initialized;
    if (this.registration === null || this.registration.spec.kiloSessionId !== input.kiloSessionId)
      return { oversized: false, fence: null, events: [], stopped: true };
    this.partText.flush();
    const kiloSessionId = this.registration.spec.kiloSessionId;
    const fence =
      input.continuation === undefined
        ? this.eventQueries.getLatestEventId()
        : input.continuation.fence;
    const events: StreamEvent[] = [];
    const encoder = new TextEncoder();
    const details = {
      sessionStatus: this.deriveSessionStatus(),
      questions: this.pendingInteractions?.questions ?? [],
      permissions: this.pendingInteractions?.permissions ?? [],
    };
    const snapshot = { oversized: false, fence, events, ...details };
    const detailsBytes = encoder.encode(JSON.stringify(snapshot)).byteLength;
    const envelopeBytes = Math.max(
      detailsBytes,
      encoder.encode(
        JSON.stringify({
          oversized: false,
          fence,
          events,
          continuation: { fence, phase: 'removals', fromId: Number.MAX_SAFE_INTEGER },
        })
      ).byteLength
    );
    let eventsBytes = 0;
    const push = (event: StreamEvent): boolean => {
      const native = toNativePublicEvent(event, kiloSessionId);
      if (
        native !== null &&
        encoder.encode(JSON.stringify(native)).byteLength > NATIVE_DELIVERY_LIMITS.eventBytes
      )
        return false;
      const eventBytes =
        encoder.encode(JSON.stringify(event)).byteLength + (events.length > 0 ? 1 : 0);
      const size = envelopeBytes + eventsBytes + eventBytes;
      if (
        size > CONTROL_PLANE_NATIVE_SNAPSHOT_MAX_BYTES &&
        (events.length > 0 || size > NATIVE_DELIVERY_LIMITS.batchBytes)
      )
        return false;
      events.push(event);
      eventsBytes += eventBytes;
      return true;
    };
    const phases = ['log', 'updates', 'removals'] as const;
    const startPhase = input.continuation?.phase ?? 'log';
    for (const phase of phases.slice(phases.indexOf(startPhase))) {
      let fromId = phase === startPhase ? (input.continuation?.fromId ?? input.fromId ?? 0) : 0;
      for (const event of this.eventQueries.iterateByFilters({
        fromId,
        toId: fence ?? 0,
        ...(phase === 'log' ? {} : { materialized: phase }),
      })) {
        const formatted = formatStreamEvent(event, this.sessionId);
        if (!push(formatted)) {
          if (events.length === 0) return { oversized: true, fence, events: [] };
          return { oversized: false, fence, events, continuation: { fence, phase, fromId } };
        }
        fromId = event.id;
      }
    }
    return detailsBytes + eventsBytes > NATIVE_DELIVERY_LIMITS.batchBytes
      ? { oversized: true, fence, events: [] }
      : snapshot;
  }

  /** The pending questions and permissions this session waits on (C1 adapter). */
  /**
   * The `/v1` chat event long-poll. It runs outside the serial mutation queue, writes no
   * transcript state and never wakes compute.
   */
  async pollChatEvents(input: {
    cursor: ChatFeedCursor | null;
    waitMs: number;
    limit: number;
  }): Promise<ChatEventPollResult> {
    await this.initialized;
    return pollChatEvents(
      {
        exists: () => this.registration !== null,
        epoch: () => chatFeedEpoch(this.ctx.storage.kv),
        updateCursor: () => this.eventQueries.getUpdateCursor(),
        prunedThrough: () => this.eventQueries.getPrunedThrough(),
        hasCursor: cursor => this.eventQueries.hasCursor(cursor),
        flush: () => this.partText.flush(),
        read: (after, limit) =>
          readChatEventPage(this.db, this.ctx.storage, {
            after,
            limit,
            maxBytes: CHAT_EVENT_PAGE_BYTES,
          }),
        status: () => chatFeedStatus(this.messages, this.pendingInteractions),
        waiters: this.chatEventWaiters,
        now: () => Date.now(),
      },
      input
    );
  }

  /** The text digest of one message's turn. Reads only; it never wakes compute. */
  async readTurnDigest(input: {
    messageId: string;
    max: number;
  }): Promise<{ type: 'found'; text: string; truncated: boolean } | { type: 'not-found' }> {
    await this.initialized;
    const index = this.messages.findIndex(message => message.messageId === input.messageId);
    const message = this.messages[index];
    if (this.registration === null || message === undefined) return { type: 'not-found' };
    this.partText.flush();
    const digest = readTurnDigest({
      db: this.db,
      storage: this.ctx.storage,
      queries: this.eventQueries,
      sessionId: this.sessionId,
      kiloSessionId: this.registration.spec.kiloSessionId,
      message,
      laterMessageIds: this.messages.slice(index + 1).map(later => later.messageId),
      max: input.max,
    });
    return { type: 'found', ...digest };
  }

  /** The stored output of one root tool call, by its digest ref. */
  async readToolRef(ref: string): Promise<ToolRefRead> {
    await this.initialized;
    if (this.registration === null) return { kind: 'not_found' };
    this.partText.flush();
    return readToolRef({
      queries: this.eventQueries,
      sessionId: this.sessionId,
      kiloSessionId: this.registration.spec.kiloSessionId,
      ref,
    });
  }

  async getPendingInteractions(): Promise<{ questions: unknown[]; permissions: unknown[] }> {
    await this.initialized;
    return this.readPendingInteractions() ?? { questions: [], permissions: [] };
  }

  async getFactoryQuestions(grantId: string) {
    await this.initialized;
    if (this.registration === null || this.metadata?.auth.factoryGrantId !== grantId) return null;
    const message = oldestOpenMessage(this.messages, 'accepted');
    const attemptId = this.currentAttemptId();
    if (this.factoryTermination() || !message || attemptId === null) return [];
    return factoryQuestions(
      this.pendingInteractions?.questions ?? [],
      this.registration.spec.kiloSessionId
    ).filter(question => {
      const receipt = factoryQuestionReceipt(this.ctx.storage.kv, question.id);
      return (
        receipt?.messageId === message.messageId &&
        receipt.attemptId === attemptId &&
        (receipt.state === 'pending' ||
          receipt.state === 'accepted' ||
          receipt.state === 'dispatching')
      );
    });
  }

  /**
   * Drops every pending question and permission. A new runtime generation can
   * no longer satisfy an old request, and the stream snapshot is rebuilt from
   * this state, so keeping it would offer the client an unanswerable prompt.
   */
  private async clearPendingInteractions(): Promise<void> {
    const current = this.pendingInteractions;
    if (current === undefined) return;
    if (current.questions.length === 0 && current.permissions.length === 0) return;
    if (this.hasFactoryGrant() && this.registration !== null) {
      const storage = this.ctx.storage.kv;
      for (const { id } of factoryQuestions(
        current.questions,
        this.registration.spec.kiloSessionId
      )) {
        const receipt = factoryQuestionReceipt(storage, id);
        if (receipt?.state === 'pending')
          storeFactoryQuestion(storage, id, { ...receipt, state: 'abandoned' });
        else if (receipt?.state === 'accepted' || receipt?.state === 'dispatching')
          storeFactoryQuestion(storage, id, { ...receipt, state: 'stale' });
      }
    }
    const next: PendingInteractions = {
      revision: current.revision + 1,
      questions: [] as unknown[],
      permissions: [] as unknown[],
    };
    this.pendingInteractions = next;
    await this.ctx.storage.put(PENDING_INTERACTIONS_KEY, next);
    this.chatEventWaiters.wake('changed');
  }

  private hasPendingInteraction(collection: PendingInteractionCollection, id: string): boolean {
    const items = this.pendingInteractions?.[collection];
    if (items === undefined) return false;
    return items.some(
      item => typeof item === 'object' && item !== null && (item as { id?: unknown }).id === id
    );
  }

  private async resolvePendingInteraction(reply: ControlPlaneAnswerReply): Promise<void> {
    const next = applyPendingInteractionEvent(
      this.pendingInteractions,
      pendingInteractionResolvedEvent(reply)
    );
    if (next !== undefined && next !== this.pendingInteractions) {
      this.pendingInteractions = next;
      await this.ctx.storage.put(PENDING_INTERACTIONS_KEY, next);
      this.chatEventWaiters.wake('changed');
    }
  }

  /**
   * Records the one-time workspace reset notice on the queued turn that owns
   * this attempt. False when no queued turn exists (a branch operation), so the
   * Sandbox DO keeps the marker for the next user send.
   */
  async recordWorkspaceReset(input: { attemptId: string; detail: string }): Promise<boolean> {
    await this.initialized;
    const parsed = z
      .object({
        attemptId: z.string().min(1).max(128),
        detail: z.string().min(1).max(CONTROL_PLANE_PREPARATION_DETAIL_MAX_LENGTH),
      })
      .parse(input);
    if (this.registration === null) return false;
    // A timed-out RPC may still commit here and be retried by the Sandbox DO.
    // Recording the notice once per attempt keeps the retry from reopening the
    // completed step or duplicating its events, and an idempotent retry returns
    // before touching the route attempt.
    const alreadyRecorded = readPreparationSteps(this.eventQueries, parsed.attemptId).some(
      step => step.key === 'workspace_reset'
    );
    if (alreadyRecorded) return true;
    // The prepare may already have accepted the turn, so any open turn owns it.
    const head = oldestOpenMessage(this.messages);
    if (head === undefined) return false;
    this.clearSetupOutputState(parsed.attemptId);
    const recorder = this.preparationRecorder(parsed.attemptId, head.messageId);
    recorder.recordNotice('workspace_reset', parsed.detail);
    // A branch operation can prepare a ready route before the first turn, so
    // this notice is what created the route's attempt and nothing else will
    // settle it. A cold start keeps its attempt open until the wrapper reports
    // that preparation finished.
    if (this.route.state === 'ready' && this.route.attemptId === parsed.attemptId)
      this.finalizeAttempt(parsed.attemptId, { status: 'completed' });
    return true;
  }

  async onRoute(update: ControlPlaneRouteNotification): Promise<void> {
    await this.initialized;
    if (this.registration === null) return;
    const parsed = controlPlaneRouteNotificationSchema.parse(update);
    await this.enqueue('onRoute', async () => {
      // A delete queued ahead of this notification wiped the session.
      if (this.registration === null || this.factoryTermination()) return;
      if (parsed.state === 'workspace-preparation-settled') {
        this.emitSynthetic(
          'cloud.workspace.preparation.settled',
          {},
          'workspace-preparation-settled'
        );
        return;
      }
      // Retired attempts must not revive a route that is now `unknown`.
      if (parsed.state !== 'unknown' && this.workspaceStop.attempts.includes(parsed.attemptId)) {
        return;
      }
      if (parsed.state !== 'unknown' && this.route.state === 'unknown') {
        const pass = this.transportPass();
        const authoritative = await this.readSandboxView(pass);
        if (authoritative === null) {
          await this.armAlarm();
          return;
        }
        if (authoritative.state !== 'unknown') {
          await this.applyView(authoritative, pass);
        } else if (this.messages.some(message => message.state === 'queued')) {
          await this.recoverQueued(pass);
        }
        await this.armAlarm();
        return;
      }
      if (parsed.state === 'lost' && parsed.attemptId === this.currentAttemptId()) {
        await this.captureQueuedRouteContainer(parsed);
      }
      if (
        this.messages.some(message => message.state === 'queued') &&
        (this.route.state === 'failed' ||
          this.transportRecovery?.since !== undefined ||
          (this.route.state === 'preparing' &&
            parsed.state !== 'unknown' &&
            (parsed.attemptId !== this.route.attemptId || parsed.state !== 'preparing')))
      ) {
        const pass = this.transportPass();
        pass.scheduleRecovery = this.transportRecovery?.since !== undefined;
        await this.recoverQueued(pass, parsed);
        await this.armAlarm();
        return;
      }
      const pass = this.transportPass();
      if (parsed.state === 'unknown') {
        await this.applyView(parsed, pass);
        await this.armAlarm();
        return;
      }
      // A notification names its route attempt. Ignore one for an older or
      // different attempt so a late `failed`/`ready` cannot act on a newer one.
      const current = this.currentAttemptId();
      if (current !== null && parsed.attemptId !== current) return;
      if (parsed.state === 'lost') {
        await this.settleMessages(
          this.messages.filter(m => m.state === 'accepted').map(m => m.messageId),
          'failed',
          parsed.reason,
          undefined,
          'coordinator',
          parsed.billingFailure
        );
        await this.applyView({ state: 'unknown' });
        await this.armAlarm();
        if (this.messages.some(message => message.state === 'queued')) {
          const view = await this.prepareSandbox(pass);
          if (view !== null) await this.applyView(view, pass);
        }
        await this.armAlarm();
        return;
      }
      await this.applyView(parsed, pass);
      await this.armAlarm();
    });
  }

  async onEvents(notification: ControlPlaneEventsNotification): Promise<void> {
    await this.initialized;
    if (this.registration === null) return;
    const parsed = controlPlaneEventsNotificationSchema.parse(notification);
    await this.enqueue('onEvents', async () => {
      // A delete queued ahead of this notification wiped the session.
      if (this.registration === null || this.factoryTermination()) return;
      const delivery = parsed.delivery;
      const receiptKey =
        delivery === undefined
          ? undefined
          : `${EVENT_RECEIPT_PREFIX}${String(delivery.expiresAt).padStart(16, '0')}/${delivery.id}`;
      const retainedFrom = Date.now() - EVENT_RECEIPT_RETENTION_MS;
      for (const [key] of this.ctx.storage.kv.list({
        prefix: EVENT_RECEIPT_PREFIX,
        end: `${EVENT_RECEIPT_PREFIX}${String(retainedFrom).padStart(16, '0')}/`,
        limit: 100,
      }))
        this.ctx.storage.kv.delete(key);
      if (delivery !== undefined && delivery.expiresAt <= retainedFrom) {
        logger
          .withFields({ sessionId: this.sessionId, eventCount: parsed.events.length })
          .warn('Dropped native event delivery past receipt retention');
        return;
      }
      const nextEvent =
        receiptKey === undefined
          ? 0
          : z
              .number()
              .int()
              .nonnegative()
              .parse(this.ctx.storage.kv.get(receiptKey) ?? 0);
      let recordedActivityChange = false;
      let questionCallbackQueued = false;
      for (const [index, event] of parsed.events.entries()) {
        if (index < nextEvent) continue;
        if (event.type === 'commands.available') {
          await this.cacheAvailableCommands(event.properties);
          continue;
        }
        if (event.type === CONTROL_PLANE_WRAPPER_FINALIZING_EVENT) {
          // Spec §10 "Finalization running".
          this.emitCloudStatus({ type: 'finalizing' });
        }
        if (SETUP_EVENT_TYPES.has(event.type)) {
          const setupEvent = controlPlaneSetupEventSchema.safeParse(event);
          if (setupEvent.success) this.recordSetupEvent(setupEvent.data);
          continue;
        }
        if (await this.rejectUnattendedInteraction(event)) {
          if (receiptKey !== undefined) this.ctx.storage.kv.put(receiptKey, index + 1);
          if (this.factoryTermination()) break;
          continue;
        }
        if (this.hasFactoryGrant()) this.observeFactoryQuestion(event);
        const next = applyPendingInteractionEvent(this.pendingInteractions, event);
        if (next !== undefined && next !== this.pendingInteractions) {
          const questionId = event.properties.id;
          const notify =
            event.type === 'question.asked' &&
            typeof questionId === 'string' &&
            !this.hasPendingInteraction('questions', questionId) &&
            this.messageCallbacks.persistQuestionCallback(event.properties);
          this.pendingInteractions = next;
          this.ctx.storage.kv.put(PENDING_INTERACTIONS_KEY, next);
          if (notify) questionCallbackQueued = true;
        }
        if (isBackgroundActivityEvent(event)) {
          this.liveState.recordActivityChange();
          recordedActivityChange = true;
        }
        await this.recordRootStatus(event);
        const rootRename = this.nativeRootRename(event);
        // A retried batch can be partially applied; commit its receipt with the row mutation.
        let buffered = false;
        const stored = this.partText.transaction(() =>
          this.ctx.storage.transactionSync(() => {
            const persisted = persistSessionEvent({
              sessionId: this.sessionId,
              event,
              queries: this.eventQueries,
              partText: this.partText,
              rootKiloSessionId: this.registration?.spec.kiloSessionId,
              onBuffered: () => {
                buffered = true;
              },
            });
            if (persisted !== null && persisted.id !== 0 && this.registration !== null)
              this.nativeLiveSummary.observe(event, this.registration.spec.kiloSessionId);
            if (receiptKey !== undefined) this.ctx.storage.kv.put(receiptKey, index + 1);
            return persisted;
          })
        );
        if (stored !== null && stored.id !== 0 && TRANSCRIPT_EVENT_TYPES.has(event.type))
          this.transcriptActivityAt = Date.now();
        if (rootRename !== undefined && stored !== null) this.pendingRootRename = rootRename;
        if (stored !== null) this.broadcast(stored, buffered);
        if (
          (event.type === 'session.created' || event.type === 'session.updated') &&
          this.registration !== null
        ) {
          const info = z
            .object({ id: z.string(), parentID: z.string() })
            .safeParse(event.properties.info);
          if (info.success) {
            // The lineage row is stored now: answer uploads that waited for this session's ancestry.
            this.settleLineageWaiters(info.data.id);
            if (
              event.type === 'session.created' &&
              readStoredHistoryLineage(this.db, this.registration.spec.kiloSessionId, info.data.id)
            )
              markHistoryHydrated(this.ctx.storage, info.data.id);
          }
        }
        this.worktreeChanges.onEvent(event.type, event.properties);
      }
      // A coalesced activity change is delivered by the alarm at the window
      // deadline; arm it here as well so the trailing edge cannot depend on the
      // caller's finalization path.
      if (recordedActivityChange || questionCallbackQueued) await this.armAlarm();
    });
  }

  private observeFactoryQuestion(event: { type: string; properties: Record<string, unknown> }) {
    const storage = this.ctx.storage.kv;
    if (event.type === 'question.asked' && this.registration !== null) {
      const [question] = factoryQuestions([event.properties], this.registration.spec.kiloSessionId);
      const active = oldestOpenMessage(this.messages, 'accepted');
      const attemptId = this.currentAttemptId();
      if (
        question &&
        active &&
        attemptId !== null &&
        !factoryQuestionReceipt(storage, question.id)
      ) {
        storeFactoryQuestion(storage, question.id, {
          messageId: active.messageId,
          attemptId,
          state: 'pending',
        });
      }
      return;
    }
    const action =
      event.type === 'question.replied'
        ? 'answer'
        : event.type === 'question.rejected'
          ? 'reject'
          : null;
    const id = event.properties.requestID;
    if (
      action === null ||
      typeof id !== 'string' ||
      id.length > 128 ||
      event.properties.sessionID !== this.registration?.spec.kiloSessionId
    )
      return;
    const receipt = factoryQuestionReceipt(storage, id);
    if (receipt?.state === 'dispatching' || receipt?.state === 'accepted') {
      const active = oldestOpenMessage(this.messages, 'accepted');
      storeFactoryQuestion(storage, id, {
        ...receipt,
        state:
          receipt.action === action &&
          receipt.attemptId === this.currentAttemptId() &&
          receipt.messageId === active?.messageId
            ? 'settled'
            : 'stale',
      });
    } else if (receipt?.state === 'pending') {
      storeFactoryQuestion(storage, id, { ...receipt, state: 'closed' });
    }
  }

  private async rejectUnattendedInteraction(event: {
    type: string;
    properties: Record<string, unknown>;
  }): Promise<boolean> {
    if (event.type !== 'question.asked' && event.type !== 'permission.asked') return false;
    const message = this.messages.find(item => item.state === 'accepted');
    if (message?.intent.unattendedMode !== 'fail' || typeof event.properties.id !== 'string')
      return false;
    const id = event.properties.id;
    const reply: ControlPlaneAnswerReply =
      event.type === 'question.asked'
        ? { action: 'reject', questionId: id }
        : { action: 'permission', permissionId: id, response: 'reject' };
    if ((await this.forwardToLiveTurn(reply)) !== 'sent') {
      if (
        !this.messages.some(
          item => item.messageId === message.messageId && item.state === 'accepted'
        )
      )
        return true;
      await this.settleMessages([message.messageId], 'failed', 'unattended_interaction');
      const capability = this.sandboxCapability('abort');
      await this.sandboxPeer()
        ?.abort({ sessionId: this.sessionId }, ...capability)
        .catch(() => undefined);
    }
    return true;
  }

  /**
   * Adopts the branch the wrapper observed when a turn settled. It becomes the
   * workspace branch used for display, callbacks and restore, and the next
   * preparation checks it out local-first so an unpushed branch survives a
   * restore. The requested `repository.upstreamBranch` never changes: it is the
   * only input to the main/master auto-commit guard, so an agent switch cannot
   * bypass that guard. Returns the branch to mirror once the turn has settled.
   */
  private async adoptObservedBranch(observation: ObservedBranch): Promise<string | undefined> {
    const metadata = this.metadata;
    if (metadata === null || !shouldAdoptObservedBranch(metadata)) return undefined;
    const launch = isLaunchObservation(metadata, observation);
    if (!launch) {
      await this.updateRegistrationBranch(observation, false, false);
      return undefined;
    }
    const configured = metadata.workspace?.branchName ?? metadata.workspace?.generatedBranchName;
    const prior = metadata.workspace?.observedBranchName;
    // A switch back to the configured branch clears the previous observation.
    // With no previous observation, an observation equal to the configured
    // branch is not a switch, so the generated/requested checkout rule stays.
    // Without a configured branch every observed branch stays observed.
    const clearing = prior !== undefined && observation.branch === configured;
    if (!clearing && (observation.branch === configured || prior === observation.branch))
      return undefined;
    const workspace = { ...metadata.workspace };
    if (clearing) delete workspace.observedBranchName;
    else workspace.observedBranchName = observation.branch;
    const validated = CurrentSessionMetadataSchema.safeParse({ ...metadata, workspace });
    if (!validated.success) {
      logger
        .withFields({ sessionId: this.sessionId })
        .warn('Observed branch produced invalid session metadata');
      return undefined;
    }
    await this.ctx.storage.put(SESSION_METADATA_KEY, serializeSessionMetadata(validated.data));
    this.metadata = validated.data;
    await this.updateRegistrationBranch(observation, true, clearing);
    return observation.branch;
  }

  /**
   * Points the stored registration spec at the observed branch for a re-prepare,
   * or back at the configured branch after a switch back. Only the launch root
   * changes, so an environment that lists the launch repository second keeps
   * every other checkout as it was.
   */
  private async updateRegistrationBranch(
    observation: ObservedBranch,
    launch: boolean,
    clearing: boolean
  ): Promise<void> {
    const registration = this.registration;
    if (registration === null) return;
    const metadata = this.metadata;
    const spec = clearing
      ? metadata === null
        ? registration.spec
        : nextRegistrationSpecForConfiguredBranch(registration.spec, metadata)
      : nextRegistrationSpecForObservedBranch(registration.spec, observation, launch);
    if (spec === registration.spec) return;
    const updated = { ...registration, spec };
    await this.ctx.storage.put(REGISTRATION_KEY, updated);
    this.registration = updated;
  }

  /**
   * Runs branch mirrors one at a time in adoption order. Two outcomes can adopt
   * different branches before the first mirror finishes; without the chain the
   * older mirror can write its branch into the rows after the newer one, and
   * nothing re-mirrors the newer branch until it changes again.
   */
  private enqueueBranchMirror(branch: string): void {
    const mirror = this.branchMirrorChain.then(() => this.mirrorObservedBranch(branch));
    this.branchMirrorChain = mirror.catch(error => {
      logger
        .withFields({
          event: 'cloud_agent_observed_branch_mirror_failed',
          sessionId: this.sessionId,
          phase: 'publication',
          errorClass: error instanceof Error ? error.name : typeof error,
        })
        .warn('Could not publish the observed branch');
    });
    this.ctx.waitUntil(this.branchMirrorChain);
  }

  /**
   * Mirrors the observed branch into the session and worktree rows so the web's
   * workspace summary shows it. A failed mirror leaves the durable session
   * metadata authoritative; it is best effort and must not fail the outcome.
   * The ingest publication runs even after a direct-row failure: it is the
   * authoritative write and the browser notification.
   */
  private async mirrorObservedBranch(branch: string): Promise<void> {
    const metadata = this.metadata;
    const kiloSessionId = metadata?.auth.kiloSessionId;
    if (metadata === null || kiloSessionId === undefined) return;
    try {
      const db = getPgDb(this.env);
      await db
        .update(cli_sessions_v2)
        .set({ git_branch: branch })
        .where(eq(cli_sessions_v2.session_id, kiloSessionId));
      const worktreeId = metadata.workspace?.worktreeId;
      if (worktreeId !== undefined) {
        await db
          .update(cloud_agent_worktrees)
          .set({ git_branch: branch })
          .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
      }
    } catch (error) {
      logger
        .withFields({
          event: 'cloud_agent_observed_branch_mirror_failed',
          sessionId: this.sessionId,
          errorClass: error instanceof Error ? error.name : typeof error,
        })
        .warn('Could not mirror the observed branch into the session rows');
    }
    // The ingest publication applies the branch as a metadata change, so the
    // browser's open chat receives `session.updated` even when the completion
    // already published the same idle status.
    await this.refreshSessionListStatus(branch);
  }

  /**
   * Publishes the current list status with the observed branch as a fresh
   * snapshot. Ingest applies the branch as a metadata change, so the browser's
   * open chat receives `session.updated` even when the status is unchanged.
   */
  private async refreshSessionListStatus(gitBranch: string): Promise<void> {
    if (
      this.metadata === null ||
      this.registration === null ||
      this.env.SESSION_INGEST === undefined
    )
      return;
    const nativeStatus = this.deriveSessionStatus()?.type;
    const status = deriveSessionListStatus({
      messages: this.messages,
      nativeStatus,
      pendingInteractions: this.pendingInteractions,
      routeState: this.route.state,
    });
    const liveSummary = this.nativeLiveSummary.settled(status);
    this.listStatusOutbox.record(
      {
        sessionId: this.registration.spec.kiloSessionId,
        kiloUserId: this.metadata.identity.userId,
        cloudAgentSessionId: this.sessionId,
      },
      status,
      Date.now(),
      {
        force: true,
        gitBranch,
        activityAt: this.transcriptActivityAt,
        ...(liveSummary === undefined
          ? {}
          : {
              transcript: {
                liveSummary,
                totalCostMicrodollars: this.eventQueries.getTotalCostMicrodollars(
                  this.sessionId,
                  this.registration.spec.kiloSessionId
                ),
              },
            }),
      }
    );
    await this.armAlarm();
  }

  /**
   * Settles one wrapper outcome. `diagnostic` is the optional second argument
   * carrying the bounded native subtype and the observed branch; it is
   * validated loosely and can never block settlement.
   */
  async onOutcome(outcome: ControlPlaneOutcome, diagnostic?: unknown): Promise<void> {
    await this.initialized;
    if (this.registration === null) return;
    const parsed = controlPlaneOutcomeSchema.parse(outcome);
    const parsedDiagnostic = controlPlaneOutcomeDiagnosticSchema.safeParse(diagnostic);
    const assistantUnknownSubtype = parsedDiagnostic.success
      ? parsedDiagnostic.data.assistantUnknownSubtype
      : undefined;
    const observed = parsedDiagnostic.success ? parsedDiagnostic.data : undefined;
    await this.enqueue('onOutcome', async () => {
      // A delete queued ahead of this outcome wiped the session.
      if (this.registration === null || this.factoryTermination()) return;
      const mirroredBranch =
        observed?.branch === undefined
          ? undefined
          : await this.adoptObservedBranch({
              branch: observed.branch,
              ...(observed.branchRepoFullName === undefined
                ? {}
                : { repoFullName: observed.branchRepoFullName }),
            });
      const reduction = settleAcceptedUpTo(
        this.messages,
        parsed.lastMessageId,
        parsed.status,
        parsed.reason,
        Date.now()
      );
      await this.applySettlement(
        reduction,
        {
          ...(parsed.assistantReason === undefined
            ? {}
            : { assistantReason: parsed.assistantReason }),
          ...(parsed.providerOwnership === undefined
            ? {}
            : { providerOwnership: parsed.providerOwnership }),
          ...(parsed.gateResult === undefined ? {} : { gateResult: parsed.gateResult }),
        },
        'wrapper_outcome',
        assistantUnknownSubtype
      );
      // The turn ended: the route is ready for the next one (spec §10).
      if (reduction.changed.length > 0) this.emitCloudStatus({ type: 'ready' });
      // The row mirror and its browser notification run after settlement, in
      // adoption order, so the forced snapshot carries the settled status and
      // the newest branch instead of racing the completion's own idle
      // publication or an older adoption's mirror.
      if (mirroredBranch !== undefined) this.enqueueBranchMirror(mirroredBranch);
      // An outcome is a terminal event: capture on it. Interruption is set only
      // by an explicit user cancel (`stop`).
      this.worktreeChanges.onOutcome({ ...parsed });
    });
  }

  async onWorktreeChangesReady(notification: WorktreeChangesReady): Promise<boolean> {
    await this.initialized;
    const parsed = worktreeChangesReadySchema.parse(notification);
    return this.enqueue('onWorktreeChangesReady', async () => {
      if (this.metadata?.workspace?.worktreeId !== parsed.worktreeId) return false;
      this.worktreeChanges.ready(parsed.revision);
      return true;
    });
  }

  async onWorkspaceArtifactsChanged(notification: WorkspaceArtifactsChanged): Promise<void> {
    await this.initialized;
    const parsed = workspaceArtifactsChangedSchema.parse(notification);
    return this.enqueue('onWorkspaceArtifactsChanged', async () => {
      const payload = JSON.stringify({ revision: parsed.revision });
      const timestamp = Date.now();
      const id = this.eventQueries.insertUnique({
        executionId: '',
        sessionId: this.sessionId,
        streamEventType: WORKSPACE_ARTIFACTS_CHANGED_EVENT,
        payload,
        timestamp,
        entityId: `workspace-artifacts/${parsed.revision}`,
      });
      if (id === null) return;
      this.broadcast({
        id,
        execution_id: '',
        session_id: this.sessionId,
        stream_event_type: WORKSPACE_ARTIFACTS_CHANGED_EVENT,
        payload,
        timestamp,
      });
    });
  }

  async getWorktreeChanges(): Promise<GetWorktreeChangesOutput> {
    await this.initialized;
    return this.worktreeChanges.get();
  }

  async getWorktreeFile(input: unknown): Promise<GetWorktreeFileOutput> {
    await this.initialized;
    return this.worktreeChanges.getFile(input);
  }

  async getWorktreeChangeStates(options?: { seedLegacy?: boolean }): Promise<WorktreeChangeStates> {
    await this.initialized;
    return this.worktreeChanges.changeStates(options);
  }

  async refreshWorktreeChanges(
    request?: WorktreeChangesRefreshRequest
  ): Promise<WorktreeChangesRefreshResult> {
    await this.initialized;
    return this.worktreeChanges.refresh(request);
  }

  private factoryCheckDeadline() {
    if (!this.hasFactoryGrant() || !this.registration || this.factoryTermination()) return null;
    const root = this.rootStatus;
    const running = root && !root.settled && (root.type === 'busy' || root.type === 'retry');
    const stored = this.ctx.storage.kv.get(FACTORY_CHECK_KEY);
    if (!running && !oldestOpenMessage(this.messages)) {
      if (stored !== undefined) this.ctx.storage.kv.delete(FACTORY_CHECK_KEY);
      return null;
    }
    const check = factoryCheckSchema.safeParse(stored);
    if (check.success) return check.data;
    const first = { dueAt: Date.now() + FACTORY_CHECK_INTERVAL_MS, retry: false };
    this.ctx.storage.kv.put(FACTORY_CHECK_KEY, first);
    return first;
  }

  private async allowFactoryWork(pass?: TransportPass): Promise<boolean> {
    const termination = this.factoryTermination();
    if (termination) {
      await this.settleFactoryTermination(termination);
      return false;
    }
    const check = this.factoryCheckDeadline();
    const startedAt = Date.now();
    if (check?.retry && check.dueAt > startedAt) return false;
    const grant = await this.currentFactoryGrant();
    const now = Date.now();
    if (grant === 'allowed') {
      // UTS verification has its own bound, independent of the Sandbox RPC budget.
      if (pass) pass.deadlineAt += now - startedAt;
      if (check && check.dueAt <= now) {
        this.ctx.storage.kv.put(FACTORY_CHECK_KEY, {
          dueAt: now + FACTORY_CHECK_INTERVAL_MS,
          retry: false,
        });
      }
      return true;
    }
    if (grant === 'unavailable' && check && !check.retry) {
      this.ctx.storage.kv.put(FACTORY_CHECK_KEY, {
        dueAt: now + ALARM_FAILURE_BACKOFF_MS,
        retry: true,
      });
      return false;
    }
    await this.denyFactoryWork(grant === 'denied' ? FACTORY_DENIED : FACTORY_UNAVAILABLE);
    return false;
  }

  private factoryTermination() {
    if (this.registration !== null && !this.hasFactoryGrant()) return null;
    const parsed = factoryTerminationSchema.safeParse(
      this.ctx.storage.kv.get(FACTORY_TERMINATION_KEY)
    );
    return parsed.success ? parsed.data : null;
  }

  private async denyFactoryWork(
    reason: typeof FACTORY_DENIED | typeof FACTORY_UNAVAILABLE = FACTORY_DENIED
  ) {
    const existing = this.factoryTermination();
    if (existing) return this.settleFactoryTermination(existing);
    const registration = this.registration;
    const grantId =
      this.metadata?.auth.factoryGrantId ?? this.runtimeAuthorization?.bindings.factoryGrantId;
    if (!registration || !grantId) return;
    const route = this.route;
    const deniedAt = Date.now();
    const termination = {
      reason,
      settled: false,
      cleanup: {
        fence: {
          grantId,
          sandboxId: registration.sandboxId,
          sessionId: this.sessionId,
          kiloSessionId: registration.spec.kiloSessionId,
          attemptId: route.state === 'unknown' ? null : route.attemptId,
          allocationId: route.state === 'unknown' ? null : (route.container?.allocationId ?? null),
          deniedAt,
        },
        dueAt: deniedAt,
        attempts: 0,
      },
    };
    this.ctx.storage.kv.put(FACTORY_TERMINATION_KEY, termination);
    this.ctx.storage.kv.delete(FACTORY_CHECK_KEY);
    this.ctx.storage.kv.delete(FACTORY_SANDBOX_RETRY_KEY);
    await this.armAlarm();
    await this.settleFactoryTermination(termination);
  }

  private async settleFactoryTermination(termination: z.infer<typeof factoryTerminationSchema>) {
    const { reason } = termination;
    const open = openMessages(this.messages);
    if (termination.settled && open.length === 0) return;
    this.worktreeChanges.markInterrupted();
    this.finalizePreparingRoute(this.route, { status: 'failed', safeError: reason });
    this.finishWorktreePreparation();
    await this.clearPendingInteractions();
    await this.settleRootStatus();
    await this.settleMessages(
      open.map(message => message.messageId),
      'failed',
      reason
    );
    if (this.route.state !== 'unknown') await this.persistRoute({ state: 'unknown' });
    if (!termination.settled) {
      this.emitCloudStatus({ type: 'error', message: reason });
      this.ctx.storage.kv.put(FACTORY_TERMINATION_KEY, { ...termination, settled: true });
    }
  }

  private async retryFactoryStop() {
    const termination = this.factoryTermination();
    if (!termination) return;
    if (this.registration !== null) await this.settleFactoryTermination(termination);
    const cleanup = termination.cleanup;
    if (cleanup === null || cleanup.dueAt > Date.now()) return;
    const { fence, attempts } = cleanup;
    const delays = FACTORY_STOP_RETRY_DELAYS_MS;
    const delayMs = delays[Math.min(attempts, delays.length - 1)] ?? ALARM_FAILURE_BACKOFF_MS;
    const next = {
      ...termination,
      settled: true,
      cleanup: {
        fence,
        dueAt: Date.now() + delayMs,
        attempts: Math.min(attempts + 1, delays.length + 1),
      },
    };
    this.ctx.storage.kv.put(FACTORY_TERMINATION_KEY, next);
    await this.armAlarm();
    const { deadlineAt } = this.transportPass();
    const peer = this.sandboxPeerFor(fence.sandboxId);
    let stop: FactoryStopResult = 'pending';
    try {
      if (peer !== null) {
        stop = await withCallScope({ deadlineAt }, () =>
          peer.stopFactoryAllocation({
            ...fence,
            ...(termination.reason === FACTORY_DENIED ? { grantDenied: true } : {}),
          })
        );
      }
      if (stop === 'not_owned') {
        logControlDiagnostic(
          'factory_stop_claim_mismatch',
          { sessionId: fence.sessionId, sandboxId: fence.sandboxId },
          'warn'
        );
      }
      if (stop !== 'pending') {
        if (this.registration === null) this.ctx.storage.kv.delete(FACTORY_TERMINATION_KEY);
        else this.ctx.storage.kv.put(FACTORY_TERMINATION_KEY, { ...next, cleanup: null });
      }
    } finally {
      if (stop === 'pending' && attempts === delays.length) {
        logControlDiagnostic(
          'factory_stop_unconfirmed',
          {
            sessionId: fence.sessionId,
            sandboxId: fence.sandboxId,
            allocationId: fence.allocationId,
            pendingMs: Date.now() - fence.deniedAt,
            retryDelayMs: delayMs,
          },
          'warn'
        );
      }
    }
  }

  async alarm(): Promise<void> {
    await this.initialized;
    if (
      await runSocketOnlyAlarm(
        this.ctx.storage,
        () => this.utsSocketAlarmAt(),
        () => this.recheckUtsSocketLiveness()
      )
    ) {
      return;
    }
    await this.enqueue('alarm', async () => {
      try {
        await this.recheckUtsSocketLiveness();
        // The alarm can wake an evicted instance; storage is authoritative.
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.loadMessages, async () => {
          this.messages = await this.loadMessages();
        });
        // Retention does not depend on a live registration: a deleted session
        // still holds rows until a sweep deletes them.
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.pruneEvents, () =>
          this.pruneEventRetention()
        );
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.factoryStop, () =>
          this.retryFactoryStop()
        );
        if (this.registration === null) return;
        let resumeFactoryQueue = false;
        if (this.hasFactoryGrant()) {
          await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.factoryGrant, async () => {
            const check = this.factoryCheckDeadline();
            if (check && check.dueAt <= Date.now()) {
              resumeFactoryQueue = (await this.allowFactoryWork()) && check.retry;
            }
          });
        }
        // A registration whose precreate failed keeps a pending flag; the alarm finishes it.
        // The alarm respects the registration's initial recovery delay so an early alarm does
        // not queue behind an in-flight eager attempt.
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.hostedPrecreate, () =>
          this.retryHostedPrecreate({ respectInitialRecoveryDelay: true })
        );
        // Retry any report/callback obligation a previous attempt could not send.
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.repairOutboxes, () =>
          this.repairOutboxes()
        );
        // The trailing half of the background-activity coalescing window.
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.backgroundActivity, async () =>
          this.liveState.publishActivityIfDue()
        );
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.retireSandboxGrants, async () => {
          if (((await sandboxGrantRetryAt(this.ctx.storage)) ?? Infinity) <= Date.now()) {
            await this.retireSandboxGrantsNow(false);
          }
        });
        const now = Date.now();
        let due = dueBackstopMessages(this.messages, now, this.sessionTimers());
        let reconciled = false;
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.messageBackstops, async () => {
          if (due.length > 0) {
            // Reconcile a dropped workspace_stopped before applying backstop failure.
            const epochBefore = this.workspaceStop.epoch;
            await this.readSandboxView(this.transportPass(false));
            reconciled = this.workspaceStop.epoch > epochBefore;
            due = dueBackstopMessages(this.messages, now, this.sessionTimers());
          }
          if (due.length > 0) {
            if (due.some(entry => entry.message.state === 'queued')) {
              await this.captureQueuedRouteContainer(this.route);
            }
            const byReason = new Map<string, string[]>();
            for (const entry of due) {
              const ids = byReason.get(entry.reason) ?? [];
              ids.push(entry.message.messageId);
              byReason.set(entry.reason, ids);
            }
            for (const [reason, ids] of byReason) {
              await this.settleMessages(ids, 'failed', reason);
            }
          }
        });
        await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.transportRecovery, async () => {
          const factoryRetry = this.factoryDeliveryRetry();
          if (factoryRetry !== undefined && factoryRetry.dueAt <= now) {
            if (factoryRetry.expiresAt <= now) {
              if (factoryRetry.key === FACTORY_COMPUTE_RETRY_KEY) {
                await this.failComputeAdmissionQueued();
              } else {
                await this.denyFactoryWork(FACTORY_UNAVAILABLE);
              }
            } else {
              await this.recoverQueued(this.transportPass(false));
              const pending = this.factoryDeliveryRetry();
              if (pending?.key === factoryRetry.key && pending.dueAt === factoryRetry.dueAt) {
                this.scheduleFactorySandboxRetry(factoryRetry.expiresAt, factoryRetry.key);
              }
            }
            return;
          }
          const recovery = this.transportRecovery;
          if (recovery !== null && recovery.dueAt <= now) {
            // A reset during the Sandbox RPC must retry this obligation with the same window.
            const pass: TransportPass = { ...this.transportPass(), recovery };
            await this.recoverQueued(pass);
            if (this.transportRecovery === recovery) await this.clearTransportRecovery();
            if (recovery.since !== undefined && pass.outcome === 'answered') {
              logControlDiagnostic('session_transport_recovery', {
                sessionId: this.sessionId,
                outcome: 'answered',
                unansweredMs: Math.max(0, Date.now() - recovery.since),
              });
            }
          } else if (
            (reconciled || resumeFactoryQueue) &&
            this.messages.some(message => message.state === 'queued')
          ) {
            await this.recoverQueued(this.transportPass(false));
          }
        });
        if (this.wakeups.nextAt() !== null && !this.cloudWakeupEnabled()) {
          await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.cloudWakeups, async () => {
            const pending = this.wakeups.latest();
            if (pending?.state === 'pending') {
              this.wakeups.cancel(pending.id);
              logControlDiagnostic('cloud_wakeup_cancelled', {
                sessionId: this.sessionId,
                reason: 'organization_disabled',
              });
              this.publishWakeupEnd(pending.id);
              this.publishWakeupState();
            }
          });
        }
        const wakeupAt = this.wakeups.nextAt();
        if (wakeupAt !== null && wakeupAt <= Date.now()) {
          await this.runAlarmObligation(SESSION_ALARM_OBLIGATIONS.cloudWakeups, async () => {
            const wakeup = await this.wakeups.fire({
              now: Date.now(),
              expiresAt:
                this.wakeups.nextAt() === null ? null : await this.wakeupAuthorizationExpiry(),
              isAdmitted: messageId =>
                this.db
                  .select({ id: controlPlaneMessages.message_id })
                  .from(controlPlaneMessages)
                  .where(eq(controlPlaneMessages.message_id, messageId))
                  .get() !== undefined,
              admit: async (messageId, prompt) => {
                const intent = this.messages.findLast(
                  message => message.intent.turn.type === 'prompt'
                )?.intent;
                const agent = intent?.agent;
                if (intent === undefined || agent?.model === undefined) return false;
                return (
                  (await this.admitMessage(
                    await this.withSessionCallbackContext({
                      messageId,
                      turn: { type: 'prompt', prompt },
                      agent: { ...agent, model: agent.model },
                      ...(intent.finalization === undefined
                        ? {}
                        : { finalization: intent.finalization }),
                    })
                  )) === 'ok'
                );
              },
            });
            if (wakeup) {
              this.publishWakeupEnd(wakeup.id);
              this.publishWakeupState();
            }
          });
        }
      } finally {
        await this.armAlarm();
      }
    });
  }

  /**
   * Bounded event-log retention. Runs only while `event_prune_next_at` is due;
   * an over-window batch schedules the next one shortly, a caught-up batch
   * clears the deadline, and a failure keeps the alarm armed on a retry delay.
   */
  private async pruneEventRetention(now = Date.now()): Promise<void> {
    if (!eventPruneDue(this.ctx.storage.kv.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY), now)) {
      return;
    }
    try {
      const { deleted, hasMore } = this.eventQueries.pruneBeyondRetention();
      this.ctx.storage.kv.put(
        EVENT_PRUNE_NEXT_AT_KEY,
        hasMore ? now + EVENT_PRUNE_BATCH_DELAY_MS : null
      );
      if (deleted > 0) {
        logControlDiagnostic('session_event_prune', {
          sessionId: this.sessionId,
          deleted,
          hasMore,
        });
      }
    } catch (error) {
      this.ctx.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, now + EVENT_PRUNE_RETRY_MS);
      logger
        .withFields({ sessionId: this.sessionId, error: errorMessage(error) })
        .warn('Session event retention sweep failed');
    }
  }

  /**
   * Heal retention scheduling after a wake. A persisted deadline with no alarm
   * (an arm that failed before) is re-armed; a log that grew without a deadline
   * gets one. Below the window nothing is scheduled at all.
   */
  private async scheduleOversizedLogPrune(now = Date.now()): Promise<void> {
    try {
      // A Worker rollback/roll-forward can insert rows without updating the
      // cached count; the high-water mark makes this wake recount once.
      this.eventQueries.revalidatePrunableCount();
      const storedDeadline = this.ctx.storage.kv.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY);
      if (typeof storedDeadline === 'number') {
        const currentAlarm = await this.ctx.storage.getAlarm();
        if (shouldReplaceAlarm(currentAlarm, storedDeadline)) await this.armAlarm();
        return;
      }
      if ((this.eventQueries.getLatestEventId() ?? 0) <= EVENT_RETENTION_KEEP) return;
      if (!this.eventQueries.hasPrunableOverflow(EVENT_RETENTION_KEEP)) return;
      this.ctx.storage.kv.put(EVENT_PRUNE_NEXT_AT_KEY, now + EVENT_PRUNE_BATCH_DELAY_MS);
      await this.armAlarm();
    } catch (error) {
      // Initialization must not fail over a retention alarm; the deadline is
      // stored and the next alarm pass arms it.
      logger
        .withFields({ sessionId: this.sessionId, error: errorMessage(error) })
        .warn('Failed to schedule the event retention alarm');
    }
  }

  /** One obligation failing must not leave the remaining work unscheduled. */
  private async runAlarmObligation(
    obligation: SessionAlarmObligation,
    task: () => Promise<unknown> | void
  ): Promise<void> {
    const retryAt = this.alarmBackoffUntil.get(obligation);
    if (retryAt !== undefined && Date.now() < retryAt) return;
    try {
      await task();
      this.alarmBackoffUntil.delete(obligation);
    } catch (error) {
      this.alarmBackoffUntil.set(obligation, Date.now() + ALARM_FAILURE_BACKOFF_MS);
      logger
        .withFields({
          sessionId: this.sessionId,
          obligation,
          error: errorMessage(error),
        })
        .error('Session alarm obligation failed');
    }
  }

  /**
   * The one place that sets the alarm. It wakes for the earliest backstop
   * deadline, transport recovery, the next report or callback obligation.
   * Outbox due times retry failed reporting even once no message is open.
   */
  private async armAlarm(): Promise<void> {
    let statusDueAt: number | null = null;
    try {
      if (
        this.metadata !== null &&
        this.registration !== null &&
        this.env.SESSION_INGEST !== undefined
      ) {
        const nativeStatus = this.deriveSessionStatus()?.type;
        const status = deriveSessionListStatus({
          messages: this.messages,
          nativeStatus,
          pendingInteractions: this.pendingInteractions,
          routeState: this.route.state,
        });
        // Registration alone is not a transition. Native work may start without
        // a Cloud message, so do not gate those updates on message admission.
        if (this.messages.length > 0 || nativeStatus !== undefined || status !== 'idle') {
          const liveSummary = this.nativeLiveSummary.settled(status);
          this.listStatusOutbox.record(
            {
              sessionId: this.registration.spec.kiloSessionId,
              kiloUserId: this.metadata.identity.userId,
              cloudAgentSessionId: this.sessionId,
            },
            status,
            Date.now(),
            {
              activityAt: this.transcriptActivityAt,
              title: this.pendingRootRename,
              // Kilo v1 reports its summary and cost through its own ingest client.
              transcript:
                liveSummary === undefined
                  ? undefined
                  : {
                      liveSummary,
                      totalCostMicrodollars: this.eventQueries.getTotalCostMicrodollars(
                        this.sessionId,
                        this.registration.spec.kiloSessionId
                      ),
                    },
            }
          );
          this.pendingRootRename = undefined;
        }
        statusDueAt = this.listStatusOutbox.nextDueAt();
      }
    } catch {
      logger
        .withFields({ sessionId: this.sessionId })
        .warn('Session list status projection failed; execution alarms are unaffected');
    }
    if (!this.messages.some(message => message.state === 'queued')) {
      await this.clearTransportRecovery();
    } else if (this.transportRecovery === null) {
      // Queued work always has a check: a lost notification is found within a minute.
      const check = queuedStatusCheck(Date.now(), this.sessionTimers());
      await this.ctx.storage.put(TRANSPORT_RECOVERY_KEY, check);
      this.transportRecovery = check;
    }
    const now = Date.now();
    pruneExpiredBackoff(this.alarmBackoffUntil, now);
    const harnessDueAt = this.runtimeHarnessRecorder.nextDueAt();
    const storedPruneNextAt = this.ctx.storage.kv.get<number | null>(EVENT_PRUNE_NEXT_AT_KEY);
    const eventPruneNextAt = typeof storedPruneNextAt === 'number' ? storedPruneNextAt : null;
    const candidates: AlarmCandidate<SessionAlarmObligation>[] = [
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.factoryStop],
        at: this.factoryTermination()?.cleanup?.dueAt ?? null,
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.factoryGrant],
        at: this.factoryCheckDeadline()?.dueAt ?? null,
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.hostedPrecreate],
        at: this.hostedPrecreatePending() ? this.hostedPrecreateAlarmAt(now) : null,
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.transportRecovery],
        at: firstAlarmAt(
          this.transportRecovery?.dueAt ?? null,
          this.factoryDeliveryRetry()?.dueAt ?? null
        ),
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.messageBackstops],
        at: nextBackstopAt(this.messages, this.sessionTimers()),
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.repairOutboxes],
        at: this.reportOutbox.nextDueAt() ?? null,
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.repairOutboxes],
        at: this.messageCallbacks.nextCallbackDueAt() ?? null,
      },
      { obligations: [SESSION_ALARM_OBLIGATIONS.repairOutboxes], at: statusDueAt },
      { obligations: [SESSION_ALARM_OBLIGATIONS.repairOutboxes], at: harnessDueAt },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.retireSandboxGrants],
        at: (await sandboxGrantRetryAt(this.ctx.storage)) ?? null,
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.cloudWakeups],
        at: this.wakeups.nextAt(),
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.backgroundActivity],
        // Without a registration the alarm returns before publishing the due
        // window; a candidate here would re-arm its past deadline forever.
        at: this.registration === null ? null : this.liveState.activityPublishDueAt(),
      },
      {
        obligations: [SESSION_ALARM_OBLIGATIONS.pruneEvents],
        at: eventPruneNextAt,
      },
    ];
    // A write replaces the pending alarm, and the runtime cancels a delivery
    // whose alarm was replaced ("alarm handler canceled with
    // requestScheduledAlarm"). Write only when the instant changes; `getAlarm`
    // is null inside the handler, so its re-arm still runs.
    const existing = await this.ctx.storage.getAlarm();
    const maintenanceAt = nextAlarmAfterFailure(candidates, this.alarmBackoffUntil, now);
    saveMaintenanceAlarmAt(this.ctx.storage, maintenanceAt);
    const nextAt = firstAlarmAt(maintenanceAt, this.utsSocketAlarmAt());
    if (nextAt === null) {
      if (existing !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    if (existing !== nextAt || isStalePastAlarm(existing, now)) {
      await this.ctx.storage.setAlarm(nextAt);
      logAlarmSchedule({
        entrypoint: 'SandboxSession',
        objectName: this.sessionId,
        source: 'arm',
        alarmAt: nextAt,
        replacedAt: existing,
      });
    }
    if (
      (statusDueAt !== null && statusDueAt <= Date.now()) ||
      (harnessDueAt !== null && harnessDueAt <= Date.now())
    ) {
      // Metadata publication never holds up preparation, answers, or outcomes.
      this.ctx.waitUntil(
        Promise.all([this.listStatusOutbox.repair(), this.runtimeHarnessRecorder.repair()])
          .then(() =>
            this.enqueue('metadataFinalize', async () => {
              // The serialized finalizer re-arms the alarm after publication.
            })
          )
          .catch(() => {
            logger
              .withFields({ sessionId: this.sessionId })
              .warn('Session list metadata repair failed');
          })
      );
    }
  }

  async getSession(): Promise<ControlPlaneSessionSnapshot> {
    await this.initialized;
    if (this.registration === null) return { type: 'session-not-found' };
    return {
      ...this.readSessionSummary(),
      messages: this.messages.map(message => ({
        messageId: message.messageId,
        state: message.state,
        createdAt: message.createdAt,
        acceptedAt: message.acceptedAt,
        settledAt: message.settledAt,
        reason: message.reason,
      })),
    };
  }

  /** Management reads need queue identity, not the entire admitted-message history. */
  async getSessionMetadataSummary(): Promise<ControlPlaneSessionMetadataSummary> {
    await this.initialized;
    const message =
      this.messages.find(message => message.state === 'accepted') ??
      this.messages.find(message => message.state === 'queued');
    return {
      metadata: await this.getMetadata(),
      snapshot:
        this.registration === null ? { type: 'session-not-found' } : this.readSessionSummary(),
      currentMessage:
        message && (message.state === 'accepted' || message.state === 'queued')
          ? { messageId: message.messageId, state: message.state }
          : null,
      hostedStorageLimit: readHostedRefusal(this.ctx.storage.kv) !== undefined,
    };
  }

  private readSessionSummary(): FoundSessionSummary {
    const registration = this.registration;
    if (!registration) throw new Error('Session not registered');
    this.partText.flush();
    const native = this.eventQueries.findByEntityId(`session/${registration.spec.kiloSessionId}`);
    const info = z
      .object({ title: z.string().optional() })
      .safeParse(
        native === null ? undefined : readNativeEventPayload(native.payload)?.properties.info
      );
    return {
      type: 'found',
      sessionId: this.sessionId,
      route: this.route,
      latestEventId: this.eventQueries.getLatestEventId(),
      updateCursor: this.eventQueries.getUpdateCursor(),
      totalCostMicrodollars: this.eventQueries.getTotalCostMicrodollars(
        this.sessionId,
        registration.spec.kiloSessionId
      ),
      ...(info.success && info.data.title !== undefined ? { title: info.data.title } : {}),
    };
  }

  async getSessionHistorySource(expectedRootKiloSessionId: string): Promise<'v1' | 'v2' | null> {
    await this.initialized;
    const rootKiloSessionId = this.registration?.spec.kiloSessionId;
    if (rootKiloSessionId !== undefined && rootKiloSessionId !== expectedRootKiloSessionId)
      return null;
    // Legacy ingest history remains readable without a DO registration; the facade resolves ownership first.
    return (
      readConversationSource({
        queries: this.eventQueries,
        kiloSessionId: expectedRootKiloSessionId,
      })?.version ?? 'v1'
    );
  }

  async getSessionMessagesPage(
    input: {
      cursor?: string;
      limit?: number;
      kiloSessionId?: string;
      expectedRootKiloSessionId?: string;
      toolDisplay?: ToolDisplayMode;
    } = {}
  ): Promise<SessionMessagesPage | null> {
    await this.initialized;
    const parsed = sessionHistoryPageInputSchema.parse(input);
    const registration = this.registration;
    const rootKiloSessionId = registration?.spec.kiloSessionId;
    if (
      rootKiloSessionId === undefined ||
      registration === null ||
      (input.expectedRootKiloSessionId !== undefined &&
        input.expectedRootKiloSessionId !== rootKiloSessionId)
    )
      return null;
    const kiloSessionId = parsed.kiloSessionId ?? rootKiloSessionId;
    if (parsed.cursor !== undefined) {
      const cursor = decodeSessionHistoryCursor(parsed.cursor);
      if (
        cursor.sessionId !== this.sessionId ||
        cursor.rootKiloSessionId !== rootKiloSessionId ||
        cursor.kiloSessionId !== kiloSessionId
      ) {
        throw new Error('Session history cursor belongs to another session');
      }
    }
    const isRoot = kiloSessionId === rootKiloSessionId;
    const { lineage, postgresOwned } = await this.readHistoryLineage(registration, kiloSessionId);
    if ((!isRoot && lineage == null) || this.registration !== registration) return null;
    if (postgresOwned) await this.ensureClientHistory(kiloSessionId);
    if (this.registration !== registration) return null;
    this.partText.flush();
    // The first page carries the rows the stream replays on connect, so a
    // client that cannot reach the socket still shows the preparation attempts
    // and the run's queued or failed turns. Older pages stay bare: the rows are
    // current state, not history. Their size is reserved from the page budget so
    // the response stays inside the page bound.
    const snapshotRows = parsed.cursor === undefined ? this.readSnapshotRows() : undefined;
    const page = readSessionMessagesPage({
      db: this.db,
      storage: this.ctx.storage,
      queries: this.eventQueries,
      sessionId: this.sessionId,
      rootKiloSessionId,
      ...parsed,
      kiloSessionId,
      metadata: isRoot ? this.metadata : null,
      parentID: lineage?.parentID,
      omittedItemCount:
        readHistoryHydration(this.ctx.storage, isRoot ? undefined : kiloSessionId)
          ?.omittedItemCount ?? 0,
      reservedBytes: snapshotRows?.bytes,
    });
    if (snapshotRows === undefined) return page;
    return {
      ...page,
      preparationAttempts: snapshotRows.preparationAttempts,
      queuedMessages: snapshotRows.queuedMessages,
    };
  }

  /**
   * Returns a descendant's lineage under the registered root and whether Postgres proved it in
   * the session's own scope. Stored SQLite lineage is consulted only when no Postgres row exists.
   */
  private async readHistoryLineage(
    registration: ControlPlaneSessionRegistration,
    kiloSessionId: string
  ): Promise<{ lineage: HistoryLineage | null | undefined; postgresOwned: boolean }> {
    const rootKiloSessionId = registration.spec.kiloSessionId;
    if (kiloSessionId === rootKiloSessionId) return { lineage: undefined, postgresOwned: true };
    const checked = await withTimeout(
      checkOwnedHistoryLineage({
        env: this.env,
        userId: registration.credentials.userId,
        organizationId: registration.credentials.orgId ?? this.metadata?.identity.orgId ?? null,
        sessionId: this.sessionId,
        rootKiloSessionId,
        kiloSessionId,
      }),
      5000,
      'Session history lineage lookup timed out'
    );
    if (checked.status === 'foreign') return { lineage: null, postgresOwned: false };
    if (checked.status === 'owned') {
      return { lineage: { parentID: checked.parentID }, postgresOwned: true };
    }
    const stored = readStoredHistoryLineage(this.db, rootKiloSessionId, kiloSessionId);
    return { lineage: stored ?? null, postgresOwned: false };
  }

  /**
   * Reads one complete stored tool call for an expanded preview. Uses the same
   * root and lineage authorization as history pages and never wakes compute.
   */
  async getSessionToolPartDetail(input: ToolPartDetailInput): Promise<ToolPartDetail | null> {
    await this.initialized;
    const parsed = toolPartDetailInputSchema.parse(input);
    const registration = this.registration;
    const rootKiloSessionId = registration?.spec.kiloSessionId;
    if (
      registration === null ||
      rootKiloSessionId === undefined ||
      (parsed.expectedRootKiloSessionId !== undefined &&
        parsed.expectedRootKiloSessionId !== rootKiloSessionId)
    )
      return null;
    const kiloSessionId = parsed.kiloSessionId ?? rootKiloSessionId;
    const { lineage, postgresOwned } = await this.readHistoryLineage(registration, kiloSessionId);
    if (
      (kiloSessionId !== rootKiloSessionId && lineage == null) ||
      this.registration !== registration
    )
      return null;
    if (postgresOwned) await this.ensureClientHistory(kiloSessionId);
    if (this.registration !== registration) return null;
    this.partText.flush();
    return readToolPartDetail({
      queries: this.eventQueries,
      sessionId: this.sessionId,
      kiloSessionId,
      messageId: parsed.messageId,
      partId: parsed.partId,
      ...(parsed.callId === undefined ? {} : { callId: parsed.callId }),
    });
  }

  private async ensureClientHistory(
    kiloSessionId = this.registration?.spec.kiloSessionId
  ): Promise<void> {
    const registration = this.registration;
    const metadata = this.metadata;
    if (
      registration === null ||
      kiloSessionId === undefined ||
      metadata === null ||
      readHistoryHydration(
        this.ctx.storage,
        kiloSessionId === registration.spec.kiloSessionId ? undefined : kiloSessionId
      )?.phase === 'complete'
    )
      return;
    // Session-ingest holds only v1 history; native v2 history lives only in this DO.
    if (
      this.eventQueries.findByEntityId(`conversation-source/${registration.spec.kiloSessionId}`) !==
      null
    )
      return;
    let hydration = this.historyHydrations.get(kiloSessionId);
    if (hydration === undefined) {
      hydration = (async () => {
        if (this.registration !== registration) return;
        await hydrateSessionHistory({
          db: this.db,
          storage: this.ctx.storage,
          ingest: sessionIngest(this.env, this.ctx),
          ingestAuth: () => sessionIngestAuth(this.env, this.ctx),
          queries: this.eventQueries,
          partText: this.partText,
          sessionId: this.sessionId,
          kiloSessionId,
          rootKiloSessionId: registration.spec.kiloSessionId,
          userId: metadata.identity.userId,
          isCurrent: () => this.registration === registration,
          broadcast: event => this.broadcast(event),
        });
      })().finally(() => {
        if (this.historyHydrations.get(kiloSessionId) === hydration)
          this.historyHydrations.delete(kiloSessionId);
      });
      this.historyHydrations.set(kiloSessionId, hydration);
    }
    try {
      // A slow hydration keeps running; the next read joins it rather than restarting it.
      await withTimeout(
        hydration,
        HISTORY_HYDRATION_WAIT_MS,
        'Session history hydration is still in progress'
      );
    } catch (error) {
      if (this.registration !== null) throw error;
    }
  }

  /**
   * Worker-facing sandbox-status RPC (spec §10, B10 badge). Returns the public
   * snapshot from the Sandbox DO; without a registered sandbox it reports the
   * static `unknown`/`status_unavailable` presentation.
   */
  async getSandboxStatus(): Promise<SandboxStatusSnapshot> {
    await this.initialized;
    const sandboxId = this.registration?.sandboxId;
    if (sandboxId === undefined) return unavailableStatusSnapshot();
    const deadlineAt = Date.now() + this.sessionTimers().sandboxRpcDeadlineMs;
    const peer = this.sandboxPeer(deadlineAt);
    if (peer === null) return unavailableStatusSnapshot();
    const snapshot = await withCallScope({ deadlineAt }, () =>
      peer.getStatusSnapshot(statusWorkspaceIdentity(this.registration))
    ).catch(() => null);
    // A bootstrap read is also the self-healing point for the pushed snapshot:
    // if the object was evicted, the status proxy is gone and this restores it.
    // Only a read that proves there is no allocation skips that attempt: a sandbox
    // with no owner has nothing to stream, while a failed read says nothing about
    // the sandbox.
    if (snapshot === null || sandboxStatusHasAllocation(snapshot))
      this.ctx.waitUntil(this.openSandboxStatusSubscription());
    return snapshot ?? unavailableStatusSnapshot();
  }

  /**
   * Worker-facing workspace status RPC. Composes the passive sandbox snapshot
   * with the sandbox's stored billing projection; it never prepares a route,
   * delivers a message or starts the container.
   */
  async getWorkspaceRuntimeStatus(): Promise<WorkspaceRuntimeStatus> {
    await this.initialized;
    const sandboxId = this.registration?.sandboxId;
    const peer = sandboxId === undefined ? null : this.sandboxPeerFor(sandboxId);
    if (peer === null) return { sandbox: unavailableStatusSnapshot(), billing: null };
    const [sandbox, billing] = await Promise.all([
      peer
        .getStatusSnapshot(statusWorkspaceIdentity(this.registration))
        .catch(() => unavailableStatusSnapshot()),
      peer.getWorkspaceBillingProjection().catch(() => null),
    ]);
    return { sandbox, billing };
  }

  /**
   * Explicit user action ("Start fresh"): remove the workspace snapshot
   * descriptor so the next start uses the environment snapshot or base image.
   * The Sandbox DO owns the descriptor and never deletes it on its own.
   * A session with no registered sandbox has nothing to discard.
   */
  async removeWorkspaceSnapshot(): Promise<{ success: true }> {
    await this.initialized;
    const sandboxId = this.registration?.sandboxId;
    const peer = sandboxId === undefined ? null : this.sandboxPeerFor(sandboxId);
    if (peer === null) return { success: true };
    return await peer.removeWorkspaceSnapshot({ sessionId: this.sessionId });
  }

  /**
   * The capture time a "Start fresh" action would discard, or null when the
   * workspace has no snapshot descriptor. Mirrors the sandbox's descriptor
   * read; it never mutates it.
   */
  async getWorkspaceSnapshotRecovery(): Promise<{ capturedAt: number | null } | null> {
    await this.initialized;
    const sandboxId = this.registration?.sandboxId;
    const peer = sandboxId === undefined ? null : this.sandboxPeerFor(sandboxId);
    if (peer === null) return null;
    return await peer.getWorkspaceSnapshotRecovery({ sessionId: this.sessionId });
  }

  /** The preparation attempts the stream replays, for the first transcript page. */
  async getPreparationAttempts(): Promise<PreparationAttempt[]> {
    await this.initialized;
    if (this.registration === null) return [];
    return listPreparationAttempts(this.eventQueries);
  }

  /** The most recent preparation attempt, for the session's read model. */
  async getLatestPreparationAttempt(): Promise<PreparationAttempt | null> {
    await this.initialized;
    if (this.registration === null) return null;
    return listPreparationAttempts(this.eventQueries).at(-1) ?? null;
  }

  /**
   * The one message/turn projection. The caller owns how a failed projection
   * read is logged: the legacy result names the session and message, the hosted
   * result must not.
   */
  private projectStoredMessage(
    message: SessionMessage,
    onProjectionFailure: (step: 'assistant' | 'preparation') => void,
    flushAssistantText: () => void
  ): SafeMessageResultResponse {
    return projectMessageResult({
      cloudAgentSessionId: this.sessionId,
      message,
      computeAccountLimitCode: computeAccountLimitCodeEnabled(this.env),
      readAssistantText: assistantMessageId => {
        try {
          flushAssistantText();
          return this.eventQueries.getAssistantAnswerByMessageId(this.sessionId, assistantMessageId)
            ?.text;
        } catch {
          onProjectionFailure('assistant');
          return undefined;
        }
      },
      readPreparation: () => {
        try {
          return readLatestPreparationAttemptForMessage(this.eventQueries, message.messageId);
        } catch {
          onProjectionFailure('preparation');
          return undefined;
        }
      },
    });
  }

  async getMessageResult(messageId: string): Promise<MessageResultRPCResponse> {
    await this.initialized;
    if (this.registration === null) return { type: 'session-not-found' };
    const message = this.messages.find(item => item.messageId === messageId);
    if (message === undefined) return { type: 'message-not-found' };
    const result = this.projectStoredMessage(
      message,
      step => {
        logger
          .withFields({ sessionId: this.sessionId, messageId })
          .warn(
            step === 'assistant'
              ? 'Unable to read the assistant answer for the message result'
              : 'Unable to read preparation for the message result'
          );
      },
      () => this.partText.flush()
    );
    return { type: 'found', result };
  }

  /**
   * The hosted status/result read: the exact submitted message when one is
   * named, otherwise the latest durably submitted turn. It shares the
   * projection with `getMessageResult` but logs fixed, identifier-free failures.
   */
  async getTurnResult(messageId?: string): Promise<TurnResultRPCResponse> {
    await this.initialized;
    if (this.registration === null) return { type: 'session-not-found' };
    const selection = selectTurnMessage(this.messages, messageId);
    if (selection.type !== 'selected') return selection;
    const onProjectionFailure = (step: 'assistant' | 'preparation') => {
      logger
        .withFields({
          event: 'cloud_agent_next_hosted_turn_result_projection_failed',
          reason: step === 'assistant' ? 'assistant_unavailable' : 'preparation_unavailable',
        })
        .warn('Hosted turn result projection failed');
    };
    const result = this.projectStoredMessage(selection.message, onProjectionFailure, () =>
      this.partText.flush(() => onProjectionFailure('assistant'))
    );
    return { type: 'found', result };
  }

  private async readRuntimeAuthorizationStatus(): Promise<SessionRuntimeAuthorizationStatus> {
    const custody = await this.readUtsRuntimeDelegation();
    if (custody) {
      return {
        state:
          custody.revoked || custody.deadlineSeconds * 1000 <= Date.now() ? 'revoked' : 'active',
      };
    }
    if (this.metadata?.auth.runtimeCredentialKind === 'uts-inference') return { state: 'revoked' };
    if (this.metadata?.auth.botRuntime) {
      const bot = await this.botRuntime.read();
      return {
        state:
          bot?.lease.state === 'active' && bot.reservation.deadline > Date.now() / 1000
            ? 'active'
            : 'revoked',
      };
    }
    const status = await readRuntimeAuthorizationRecoveryState({
      metadata: this.metadata,
      getAuthorization: () => this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY),
    });
    const workspaceSessionId =
      !this.hasFactoryGrant() && this.metadata?.allowSubagentSessions === true
        ? workspaceSessionIdForMetadata(this.metadata)
        : undefined;
    return workspaceSessionId === undefined ? status : { ...status, workspaceSessionId };
  }

  /**
   * Stored runtime-authorization status (legacy `getRuntimeAuthorizationStatus`
   * plus the recovery-state read). One authoritative 4-state read over the
   * persisted authorization: `legacy`/`active` need no recovery, `expired`
   * carries the id the Worker needs to mint a replacement, `revoked` is denied.
   */
  async getRuntimeAuthorizationStatus(): Promise<SessionRuntimeAuthorizationStatus> {
    await this.initialized;
    return await this.readRuntimeAuthorizationStatus();
  }

  /**
   * One read-only RPC returning both the grouped metadata and the stored
   * runtime-authorization status for continuation preflight.
   */
  async getContinuationPreflight(): Promise<ContinuationPreflight> {
    await this.initialized;
    const metadata = this.metadataSnapshot();
    const runtimeAuthorization = await this.readRuntimeAuthorizationStatus();
    return { metadata, runtimeAuthorization };
  }

  /**
   * C1c expiry recovery (legacy `recoverExpiredRuntimeAuthorization`). Replaces
   * an expired stored authorization with a freshly minted one. The Sandbox DO
   * owns physical wrapper retirement, so this releases the current route before
   * committing; only an idle session with no open work is recovered.
   */
  async recoverExpiredRuntimeAuthorization(input: {
    ownerId: string;
    expectedOldId: string;
    runtimeAuthorizationSeal: string;
    /** The `kilo-api` token, or the combined token from an earlier Worker version. */
    runtimeToken: string;
    runtimeTokens?: RuntimeTokens;
  }): Promise<{
    status: 'recovered' | 'not-needed' | 'denied' | 'busy' | 'retry' | 'unavailable';
  }> {
    await this.initialized;
    const runtimeTokens = RuntimeTokensSchema.optional().safeParse(input.runtimeTokens);
    if (!runtimeTokens.success) return { status: 'denied' };
    return this.enqueue('recoverExpiredRuntimeAuthorization', async () => {
      const metadata = this.metadata;
      if (metadata === null || metadata.identity.userId !== input.ownerId) {
        return { status: 'denied' as const };
      }
      let secret: string | null;
      try {
        secret = await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx);
      } catch (error) {
        if (secretReadFailure(error)?.retryable) return { status: 'unavailable' as const };
        secret = null;
      }
      if (!secret) return { status: 'denied' as const };
      let fresh: RuntimeAuthorization;
      try {
        fresh = await unsealRuntimeAuthorization(input.runtimeAuthorizationSeal, secret, {
          resourceKind: 'cloud-agent-next',
          resourceId: metadata.identity.sessionId,
          userId: metadata.identity.userId,
          organizationId: metadata.identity.orgId,
        });
        if (!matchesFactoryGrant(metadata, fresh)) return { status: 'denied' as const };
        if (this.hasFactoryGrant()) {
          if (
            !this.storedFactoryAuthorization() ||
            !(await validFactoryRuntimeTokens(
              issuedRuntimeTokenAuth({ token: input.runtimeToken, tokens: runtimeTokens.data }),
              fresh,
              secret
            ))
          ) {
            return { status: 'denied' as const };
          }
          const grant = await checkFactoryGrant(this.env, this.ctx, metadata, fresh);
          if (grant !== 'allowed') return { status: grant };
        }
      } catch {
        return { status: 'denied' as const };
      }
      if (fresh.state !== 'active') return { status: 'denied' as const };

      const state = await this.getRuntimeAuthorizationStatus();
      if (state.state === 'legacy' || state.state === 'active') {
        return { status: 'not-needed' as const };
      }
      if (state.state !== 'expired' || state.id !== input.expectedOldId) {
        return { status: 'denied' as const };
      }
      if (openMessages(this.messages).length > 0) return { status: 'busy' as const };

      const peer = this.sandboxPeer();
      if (peer !== null) {
        try {
          // Revoking the route retires the wrapper still holding the expired
          // credential; the next send prepares a fresh route.
          await peer.release({ sessionId: this.sessionId }, ...this.sandboxCapability('release'));
        } catch {
          return { status: 'retry' as const };
        }
      }

      const current = RuntimeAuthorizationSchema.safeParse(
        await this.ctx.storage.get<unknown>(RUNTIME_AUTHORIZATION_KEY)
      );
      const latest = this.metadata;
      if (
        !current.success ||
        current.data.id !== input.expectedOldId ||
        !matchesFactoryGrant(metadata, current.data) ||
        current.data.state !== 'active' ||
        Date.parse(current.data.delegationExpiresAt) > Date.now() ||
        latest === null ||
        latest.identity.sessionId !== metadata.identity.sessionId
      ) {
        return { status: 'retry' as const };
      }
      const updated: SessionMetadata = {
        ...latest,
        auth: {
          ...latest.auth,
          ...issuedRuntimeTokenAuth({ token: input.runtimeToken, tokens: runtimeTokens.data }),
        },
      };
      await this.ctx.storage.put({
        [RUNTIME_AUTHORIZATION_KEY]: fresh,
        [SESSION_METADATA_KEY]: serializeSessionMetadata(updated),
      });
      this.runtimeAuthorization = fresh;
      this.metadata = updated;
      return { status: 'recovered' as const };
    });
  }

  /**
   * C1c: closes the browser sockets of this session — the event stream and the
   * browser side of each bridged terminal — releases its route at the Sandbox DO,
   * and returns how many sockets it closed. Reads the organization from the same
   * persisted session metadata and only acts on a match. The release retires the
   * route and its organization-attributed grant, removes the wrapper path and
   * ends the running turn, so organization-scoped execution stops instead of
   * continuing on a grant that outlives the membership.
   */
  async closeOrgStreams(organizationId: string): Promise<number> {
    await this.initialized;
    const orgId = this.metadata?.identity.orgId;
    if (!orgId || orgId !== organizationId) return 0;
    let closed = 0;
    for (const socket of this.ctx.getWebSockets('stream')) {
      closeWebSocketQuietly(socket, 1000, 'session access revoked');
      closed++;
    }
    closed += this.terminals.closeBrowserSockets(1000, 'session access revoked');
    // A server-initiated close delivers no webSocketClose event; release the
    // outbound status proxy here when this was the last attending socket.
    this.closeSandboxStatusSubscriptionIfIdle();
    const peer = this.sandboxPeer();
    if (peer !== null) {
      // No route (an unregistered or already released sandbox) makes this a
      // no-op. A failed release stays visible to the caller, which reports the
      // failed revocation close instead of assuming the route is gone.
      const capability = this.sandboxCapability('release');
      await (this.sandboxPeer() ?? peer).release({ sessionId: this.sessionId }, ...capability);
    }
    return closed;
  }

  /**
   * C1c: updates a prepared session's callback target (legacy `tryUpdate`,
   * retained for `services/code-review-infra`). Stores the same grouped
   * persisted session metadata.
   */
  async tryUpdate(updates: { callbackTarget?: CallbackTarget | null }): Promise<OperationResult> {
    await this.initialized;
    return this.enqueue('tryUpdate', async () => {
      const metadata = this.metadata;
      if (metadata === null) {
        return { success: false, error: 'Session metadata is not available' };
      }
      const updated: SessionMetadata = { ...metadata };
      if (updates.callbackTarget === null) {
        delete updated.callback;
      } else if (updates.callbackTarget !== undefined) {
        updated.callback = { target: updates.callbackTarget };
      }
      let serialized: SessionMetadata;
      try {
        serialized = serializeSessionMetadata(updated);
      } catch (error) {
        return {
          success: false,
          error: `Invalid metadata after update: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      await this.ctx.storage.put(SESSION_METADATA_KEY, serialized);
      this.metadata = serialized;
      return { success: true };
    });
  }

  /**
   * Delete the session (legacy `deleteSession`): remove its sandbox route (spec
   * §6 `release (session deleted)`), then tear the session down. A reserved bot
   * launch must be revoked even if registration never committed.
   */
  async deleteSession(): Promise<'deleted' | 'revocation-pending'> {
    await this.initialized;
    return this.enqueue('deleteSession', async () => {
      const botLaunch =
        this.metadata?.auth.botRuntime === true ||
        (this.registration === null && (await this.botRuntime.hasReservation()));
      if (botLaunch && 'state' in (await this.stopBotRuntime())) {
        return 'revocation-pending';
      }
      if (this.registration === null) {
        if (botLaunch) await this.resetSessionStorage(undefined, true);
        // A UTS create that never registered can still hold the delegation it was issued.
        const custody = await this.readUtsRuntimeDelegation();
        if (custody) await this.revokeUtsRuntimeDelegation(custody);
        return 'deleted';
      }
      await this.deleteRegisteredSession();
      return 'deleted';
    });
  }

  async preparePersonalSessionDeletion(
    identity: PersonalSessionDeletionIdentity
  ): Promise<PersonalSessionDeletionTarget | null> {
    await this.initialized;
    return this.enqueue('preparePersonalSessionDeletion', async () => {
      const completed = this.completedPersonalDeletion(identity);
      if (completed !== undefined) return { kind: 'deleted' as const, receipt: completed };
      if (this.registration === null && this.metadata === null) {
        // A reservation outlives a reset that dropped the registration, and Cloud Ingest may
        // already own the session, so it must be revoked before the deletion is acknowledged.
        const reservation = await this.botRuntime.reservation();
        if (!this.matchesPersonalDeletionReservation(reservation, identity)) {
          return { kind: 'absent' as const, receipt: { ...identity, generation: null } };
        }
      } else if (!this.matchesPersonalDeletion(identity)) {
        return null;
      }
      let generation = this.ctx.storage.kv.get<string>(DELETE_GENERATION_KEY);
      if (generation === undefined) {
        generation = crypto.randomUUID();
        this.ctx.storage.kv.put(DELETE_GENERATION_KEY, generation);
      }
      return {
        kind: 'live' as const,
        receipt: { ...identity, workspaceId: this.metadata?.workspace?.worktreeId, generation },
      };
    });
  }

  async deletePersonalSessionIfCurrent(
    receipt: PersonalSessionDeletionReceipt
  ): Promise<boolean | 'revocation-pending'> {
    await this.initialized;
    return this.enqueue('deletePersonalSessionIfCurrent', async () => {
      const completed = this.completedPersonalDeletion(receipt);
      if (completed !== undefined) {
        return receipt.generation === null || completed.generation === receipt.generation;
      }
      // A bot session must revoke its remote runtime before the wipe; an
      // unconfirmed revocation keeps the session so the delete is retried.
      const reservation = await this.botRuntime.reservation();
      const reservationOwnsReceipt = this.matchesPersonalDeletionReservation(reservation, receipt);
      const revokeBot = async () => {
        if (this.metadata?.auth.botRuntime !== true && !reservationOwnsReceipt) return true;
        return !('state' in (await this.stopBotRuntime()));
      };
      if (this.registration === null && this.metadata === null && reservationOwnsReceipt) {
        // Only the reservation identifies this session after a reset; keep the auth and
        // tenant check, then revoke before writing the receipt and the consumed-launch marker.
        if (!(await revokeBot())) return 'revocation-pending';
        await this.resetSessionStorage(receipt, true);
        return true;
      }
      if (receipt.generation === null) {
        if (
          this.registration?.spec.kiloSessionId !== receipt.kiloSessionId &&
          this.metadata?.auth.kiloSessionId !== receipt.kiloSessionId
        ) {
          this.ctx.storage.kv.put(DELETE_RECEIPT_PREFIX + receipt.kiloSessionId, receipt);
          return true;
        }
        if (!this.matchesPersonalDeletion(receipt)) return false;
        if (!(await revokeBot())) return 'revocation-pending';
        await this.deleteRegisteredSession({
          ...receipt,
          generation: this.ctx.storage.kv.get<string>(DELETE_GENERATION_KEY) ?? null,
          workspaceId: this.metadata?.workspace?.worktreeId,
        });
        return true;
      }
      if (
        !this.matchesPersonalDeletion(receipt) ||
        this.ctx.storage.kv.get<string>(DELETE_GENERATION_KEY) !== receipt.generation
      )
        return false;
      if (!(await revokeBot())) return 'revocation-pending';
      await this.deleteRegisteredSession(receipt);
      return true;
    });
  }

  private matchesPersonalDeletionReservation(
    reservation: BotReservation | null,
    identity: PersonalSessionDeletionIdentity
  ): boolean {
    return (
      reservation !== null &&
      reservation.binding.subject === identity.ownerId &&
      reservation.binding.organizationId === null &&
      reservation.sessionId === identity.cloudAgentSessionId &&
      reservation.kiloSessionId === identity.kiloSessionId
    );
  }

  private matchesPersonalDeletion(identity: PersonalSessionDeletionIdentity): boolean {
    const metadata = this.metadata;
    return (
      this.registration?.spec.kiloSessionId === identity.kiloSessionId &&
      metadata?.auth.kiloSessionId === identity.kiloSessionId &&
      metadata.identity.userId === identity.ownerId &&
      metadata.identity.sessionId === identity.cloudAgentSessionId &&
      metadata.identity.orgId === undefined &&
      (identity.workspaceId === undefined ||
        metadata.workspace?.worktreeId === identity.workspaceId)
    );
  }

  private completedPersonalDeletion(identity: PersonalSessionDeletionIdentity) {
    const completed = this.ctx.storage.kv.get<PersonalSessionDeletionReceipt>(
      DELETE_RECEIPT_PREFIX + identity.kiloSessionId
    );
    return completed?.ownerId === identity.ownerId &&
      completed.cloudAgentSessionId === identity.cloudAgentSessionId &&
      (identity.workspaceId === undefined || completed.workspaceId === identity.workspaceId)
      ? completed
      : undefined;
  }

  private isRetiredRegistration(metadata: SessionMetadata): boolean {
    const kiloSessionId = metadata.auth.kiloSessionId;
    return (
      kiloSessionId !== undefined &&
      this.completedPersonalDeletion({
        ownerId: metadata.identity.userId,
        cloudAgentSessionId: metadata.identity.sessionId,
        kiloSessionId,
      }) !== undefined
    );
  }

  private async deleteRegisteredSession(receipt?: PersonalSessionDeletionReceipt): Promise<void> {
    const peer = this.sandboxPeer();
    if (peer !== null) {
      const standalone =
        this.metadata !== null && this.metadata.workspace?.worktreeId === undefined;
      await peer.release(
        standalone
          ? { sessionId: this.sessionId, reason: 'standalone_session_deleted' }
          : { sessionId: this.sessionId },
        ...this.sandboxCapability('release')
      );
    }
    await this.settleWorkspaceAuthorityBeforeDelete();
    await this.tearDownSession(receipt);
  }

  /**
   * Worktree deletion, phase 1 (legacy `beginWorktreeDeletion`): validate the
   * request against stored metadata, close this session's sockets, and return
   * the runtime location plus the child Kilo sessions the Worker collects into
   * the deletion manifest. Sandbox resource cleanup is owned by the Sandbox DO
   * (`deleteWorktreeResources`); this session-side method holds no per-worktree
   * deletion state of its own.
   */
  async beginWorktreeDeletion(input: {
    worktreeId: string;
    kiloSessionId: string;
    ownerId: string;
    organizationId?: string;
  }): Promise<{
    location: CloudAgentWorktreeLocation | null;
    children: CloudAgentChildSessionLineage[];
    directory: string | null;
  }> {
    await this.initialized;
    const worktreeId = cloudAgentWorktreeIdSchema.parse(input.worktreeId);
    const metadata = this.metadata;
    if (metadata === null) return { location: null, children: [], directory: null };
    if (
      metadata.workspace?.worktreeId !== worktreeId ||
      metadata.auth.kiloSessionId !== input.kiloSessionId ||
      metadata.identity.userId !== input.ownerId ||
      metadata.identity.orgId !== input.organizationId
    ) {
      throw new Error('Worktree identity conflict');
    }
    for (const socket of this.ctx.getWebSockets())
      closeWebSocketQuietly(socket, 1001, 'Worktree deleted');
    const location = this.worktreeLocation(metadata);
    const registration = this.registration;
    const children =
      registration === null
        ? []
        : readWorktreeChildSessions({
            db: this.db,
            sessionId: this.sessionId,
            ownKiloSessionId: registration.spec.kiloSessionId,
            directory: registration.spec.directory,
          });
    return {
      location: location === null ? null : cloudAgentWorktreeLocationSchema.parse(location),
      children,
      directory: registration?.spec.directory ?? null,
    };
  }

  /**
   * Worktree deletion, phase 2 (legacy `finishWorktreeDeletion`): purge this
   * session's data once the Sandbox DO confirmed the worktree cleanup, for the
   * stored worktree binding. Idempotent and holds no per-worktree state: the
   * Sandbox DO already removed the routes.
   */
  async finishWorktreeDeletion(worktreeId: string): Promise<void> {
    await this.initialized;
    const requested = cloudAgentWorktreeIdSchema.parse(worktreeId);
    if (this.registration === null) return;
    if (this.metadata !== null && this.metadata.workspace?.worktreeId !== requested) {
      throw new Error('Worktree identity conflict');
    }
    await this.enqueue('finishWorktreeDeletion', async () => {
      await this.tearDownSession();
    });
  }

  private async revokeUtsRuntimeDelegation(custody: RuntimeDelegationCustody): Promise<void> {
    if (custody.deadlineSeconds * 1000 <= Date.now()) return;
    if (!custody.revoked)
      await this.ctx.storage.put(RUNTIME_DELEGATION_KEY, { ...custody, revoked: true });
    this.utsInference = undefined;
    invalidateUtsRuntimeHandleVerificationCache({ sessionId: custody.sessionId });
    try {
      const result = await revokeRuntimeDelegation(
        runtimeDelegationCall(this.env, 'lifecycle', promise => this.ctx.waitUntil(promise)),
        {
          delegationId: custody.delegation_id,
          signal: runtimeDelegationSignal(),
        }
      );
      if (result.status !== 'revoked') throw new Error('Runtime delegation revocation unavailable');
    } finally {
      // A verification that started while revocation was in flight observed the pre-revocation
      // state; clear the epoch again even when revocation fails so its result cannot repopulate
      // the cache.
      invalidateUtsRuntimeHandleVerificationCache({ sessionId: custody.sessionId });
    }
  }

  /**
   * The delete tail shared by `deleteSession` and `finishWorktreeDeletion`:
   * close client sockets, stop worktree capture, settle any open message as
   * cancelled/interrupted (legacy `snapshotDeletedMessages`, so a delete cannot
   * drop an open turn without its terminal report/callback), force-flush every
   * pending report/callback obligation regardless of backoff, then wipe. Always
   * runs under the serial queue.
   */
  private async tearDownSession(receipt?: PersonalSessionDeletionReceipt): Promise<void> {
    const custody = await this.readUtsRuntimeDelegation();
    if (custody) await this.revokeUtsRuntimeDelegation(custody);
    // The grant must be ended before the storage that records it is gone; a failure retries the
    // delete, for a session delete and a worktree delete alike.
    if ((await this.retireSandboxGrantsNow(true)) !== null) {
      throw new Error('Sandbox grant end unavailable');
    }
    const parentSessionId = this.metadata?.parentCloudAgentSessionId;
    const ownerId = this.metadata?.identity.userId;
    const wakeup = this.wakeups.latest();
    if (wakeup?.state === 'pending') {
      this.wakeups.cancel(wakeup.id);
      this.publishWakeupEnd(wakeup.id);
      this.publishWakeupState();
    }
    this.cancelSandboxStatusReopen();
    this.sandboxStatusSubscription?.close(1001, 'Session deleted');
    this.sandboxStatusSubscription = null;
    for (const socket of this.ctx.getWebSockets())
      closeWebSocketQuietly(socket, 1001, 'Session deleted');
    // A late capture after this must not write the deleted worktree's diff.
    this.worktreeChanges.suppress();
    const openIds = openMessages(this.messages).map(message => message.messageId);
    if (openIds.length > 0) {
      await this.settleMessages(openIds, 'cancelled', 'interrupted');
    }
    await this.repairOutboxes(Number.MAX_SAFE_INTEGER);
    this.logDiscardedObligations();
    await this.resetSessionStorage(receipt);
    if (
      parentSessionId !== undefined &&
      parentSessionId !== this.sessionId &&
      ownerId !== undefined
    ) {
      await this.pruneChildRegistryEntry(ownerId, parentSessionId);
    }
  }

  /**
   * A chat that created its workspace hands the workspace authority over
   * before its own storage is wiped. A workspace chat leaves it to the
   * workspace, which outlives this chat; a chat without a worktree is the whole
   * workspace, so deleting it ends that authority.
   */
  private async settleWorkspaceAuthorityBeforeDelete(): Promise<void> {
    const metadata = this.metadata;
    if (metadata?.allowSubagentSessions !== true || !isWorkspaceAnchorMetadata(metadata)) return;
    const ownerId = metadata.identity.userId;
    const workspaceSessionId = metadata.identity.sessionId;
    if (metadata.workspace?.worktreeId === undefined) {
      await getWorkspaceStub(this.env, ownerId, workspaceSessionId).markDeleted();
      return;
    }
    await getWorkspaceStub(this.env, ownerId, workspaceSessionId).describe();
  }

  private async pruneChildRegistryEntry(ownerId: string, parentSessionId: string): Promise<void> {
    try {
      await getWorkspaceStub(this.env, ownerId, parentSessionId).forgetChild(this.sessionId);
    } catch (error) {
      logger
        .withFields({
          sessionId: this.sessionId,
          parentSessionId,
          error: error instanceof Error ? error.message : String(error),
        })
        .warn('Failed to prune deleted child from parent workspace registry');
    }
  }

  /** Names the obligations a delete could not deliver; never logs secrets. */
  private logDiscardedObligations(): void {
    const reports = this.reportOutbox.pendingCount();
    const callbacks = this.messageCallbacks.pendingCallbackCount();
    if (reports === 0 && callbacks === 0) return;
    logger
      .withFields({ sessionId: this.sessionId, reports, callbacks })
      .warn('Discarding undelivered report/callback obligations on session deletion');
  }

  /** The sandbox location projection both runtime-location and deletion use. */
  private worktreeLocation(metadata: SessionMetadata): CloudAgentWorktreeLocation | null {
    const locator = sessionRuntimeLocator(metadata);
    return locator === null ? null : locator.location;
  }

  /**
   * Wipe this DO back to its fresh V2 state: no registration, no messages, no
   * events, no child registry, no outbox, and the V2 migrations re-applied. The
   * generation key is restored so a later instance runs the normal V2 init
   * rather than the old-plane wipe.
   *
   * Retain a locator for an accepted shared handle and a consumed-launch
   * marker for a bot workspace; other sessions use the original wipe.
   */
  private async resetSessionStorage(
    completed?: PersonalSessionDeletionReceipt,
    consumedBotLaunch = this.metadata?.auth.botRuntime === true
  ): Promise<void> {
    const locator = await this.acceptedHandleLocatorForWipe();
    // A later flush must not write buffered text or preparation output into wiped storage.
    this.partText.clear();
    this.cancelPreparationOutput();
    const metadata = this.metadata;
    const generation = this.ctx.storage.kv.get<string>(DELETE_GENERATION_KEY);
    const kiloSessionId = metadata?.auth.kiloSessionId;
    const receipt =
      completed ??
      (generation !== undefined &&
      kiloSessionId !== undefined &&
      metadata !== null &&
      metadata.identity.orgId === undefined
        ? {
            generation,
            kiloSessionId,
            ownerId: metadata.identity.userId,
            cloudAgentSessionId: metadata.identity.sessionId,
            workspaceId: metadata.workspace?.worktreeId,
          }
        : undefined);
    if (
      locator === null &&
      receipt === undefined &&
      !consumedBotLaunch &&
      !this.factoryTermination()?.cleanup
    ) {
      const [existingReceipt] = this.ctx.storage.kv.list({
        prefix: DELETE_RECEIPT_PREFIX,
        limit: 1,
      });
      if (existingReceipt === undefined) {
        await this.resetSessionStorageByDeleteAll();
        return;
      }
    }
    await this.resetSessionStorageWithTombstones(locator, consumedBotLaunch, receipt);
  }

  private async resetSessionStorageByDeleteAll(): Promise<void> {
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put(
      CONTROL_PLANE_STORAGE_GENERATION_KEY,
      CONTROL_PLANE_STORAGE_GENERATION
    );
    await migrate(this.db, migrations);
    this.clearSessionInMemoryState();
  }

  /**
   * Keep the deletion tombstones and wipe application state atomically.
   */
  private async resetSessionStorageWithTombstones(
    locator: WipeLocator | null,
    consumedBotLaunch: boolean,
    receipt: PersonalSessionDeletionReceipt | undefined
  ): Promise<void> {
    const retainFactoryStop = this.factoryTermination()?.cleanup != null;
    runTransactionalWipe({
      storage: this.ctx.storage,
      generationKey: CONTROL_PLANE_STORAGE_GENERATION_KEY,
      generation: CONTROL_PLANE_STORAGE_GENERATION,
      locatorKey: WIPE_LOCATOR_KEY,
      locator,
      ...(consumedBotLaunch ? { retained: { [BOT_LAUNCH_CONSUMED_KEY]: true } } : {}),
      retainKey: key =>
        key.startsWith(DELETE_RECEIPT_PREFIX) ||
        (key === FACTORY_TERMINATION_KEY && retainFactoryStop),
      writeReceipt:
        receipt === undefined
          ? undefined
          : () => {
              const key = DELETE_RECEIPT_PREFIX + receipt.kiloSessionId;
              if (this.ctx.storage.kv.get(key) === undefined) this.ctx.storage.kv.put(key, receipt);
            },
      deleteApplicationTables: () => {
        this.db.delete(controlPlaneMessages).run();
        this.db.delete(events).run();
        this.ctx.storage.kv.delete(EVENT_PRUNABLE_COUNT_KEY);
        this.ctx.storage.kv.delete(EVENT_PRUNE_NEXT_AT_KEY);
        this.db.delete(cloudAgentChildSessions).run();
        this.db.delete(historyImport).run();
        this.db.delete(sessionCostTotals).run();
        this.db.delete(costBackfillState).run();
        this.db.delete(cloudWakeups).run();
      },
    });
    this.clearSessionInMemoryState();
    this.wipeLocator = locator;
    // Keep the existing wakeup until the serial queue can recompute the alarm for the retained stop.
    if (!retainFactoryStop) await this.ctx.storage.deleteAlarm();
  }

  /**
   * The tombstone a wipe must keep, or null when the session issued no accepted
   * handle (or has no Sandbox to ask). A transport failure propagates so
   * `deleteSession` aborts before wiping and is retried, rather than wiping an
   * issuer whose accepted handle survivors still need to resolve.
   */
  private async acceptedHandleLocatorForWipe(): Promise<WipeLocator | null> {
    if (this.hasFactoryGrant()) return null;
    const sandboxId =
      this.registration?.sandboxId ??
      this.metadata?.workspace?.sandboxId ??
      this.wipeLocator?.sandboxId;
    if (sandboxId === undefined) return null;
    const peer = this.sandboxPeerFor(sandboxId);
    if (peer === null) return null;
    const context = await peer.getAcceptedHandleIssuerLocator(this.sessionId);
    if (context === null) return null;
    return { version: 1, sandboxId, ...context };
  }

  private clearSessionInMemoryState(): void {
    clearSessionIngestRuntimeState(this.ctx.storage, this.sessionIngestRuntimeHeld);
    this.chatEventWaiters.wake('deleted');
    this.botRuntime.invalidate();
    this.reportOutbox.invalidate();
    this.messageCallbacks.invalidate();
    this.registration = null;
    this.metadata = null;
    this.wipeLocator = null;
    this.runtimeAuthorization = undefined;
    this.utsInference = undefined;
    this.utsRenewal = undefined;
    this.messages = [];
    this.route = { state: 'unknown' };
    this.transportRecovery = null;
    this.pendingInteractions = undefined;
    this.availableCommands = { commands: [] };
    this.rootStatus = undefined;
    this.workspaceStop = { epoch: 0, at: 0, attempts: [] };
    this.historyHydrations.clear();
    this.worktreePreparationGeneration = undefined;
    this.preparationRecorders.clear();
    this.cancelPreparationOutput();
  }

  /** Worker-facing terminal RPC (spec §10); routing/handler wiring is C1. */
  async terminalCreate(input: {
    operationId: string;
    cols?: number;
    rows?: number;
  }): Promise<OperationResult<{ pty: WrapperPty }>> {
    await this.initialized;
    return this.terminals.create(input);
  }

  async terminalResize(input: {
    ptyId: string;
    cols: number;
    rows: number;
  }): Promise<OperationResult<{ pty: WrapperPty }>> {
    await this.initialized;
    return this.terminals.resize(input);
  }

  async terminalClose(input: { ptyId: string }): Promise<OperationResult<{ success: boolean }>> {
    await this.initialized;
    const result = await this.terminals.close(input);
    // Closing the PTY also closes its browser socket without a webSocketClose
    // event; release the status proxy if that was the last attending socket.
    this.closeSandboxStatusSubscriptionIfIdle();
    return result;
  }

  /**
   * Worker-facing preview resolver (spec §10). Runs on the RPC path, not the
   * operation queue, so a preview never waits behind queued messages. It owns
   * only eligibility and routing; the provider coordinates come from the
   * Sandbox DO's off-queue `previewTarget` read.
   */
  async resolvePreviewTarget(): Promise<ResolvedPreviewTarget> {
    await this.initialized;
    return this.preview.resolve();
  }

  /**
   * Worker-facing live preview discovery. Eligibility and the sandbox owner are
   * decided here; the Sandbox DO checks route/allocation state and relays the
   * scan to the bound wrapper. A stopped or idle sandbox is reported as
   * `not_running`/`not_ready` and is never started or woken.
   */
  async listPreviewServices(): Promise<ListPreviewServicesOutput> {
    await this.initialized;
    const metadata = this.metadata;
    if (metadata === null) return { services: [], status: 'not_ready' };
    if (!isControlSession(metadata.identity.sessionId) || !isTerminalSessionEligible(metadata)) {
      return { services: [], status: 'unsupported' };
    }
    const sandboxId = metadata.workspace?.sandboxId;
    if (sandboxId === undefined || sandboxId.length === 0) {
      return { services: [], status: 'not_ready' };
    }
    const scope: PreviewSandboxScope = {
      ownerId: metadata.identity.userId,
      organizationId: metadata.identity.orgId ?? null,
      scopeId: metadata.workspace?.worktreeId ?? metadata.identity.sessionId,
    };
    const peer = this.sandboxPeerFor(sandboxId);
    if (peer === null) return { services: [], status: 'not_running' };
    return peer.previewServices(scope);
  }

  async fetch(request: Request): Promise<Response> {
    await this.initialized;
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (pathname === '/terminal/browser') {
      const response = await this.terminals.handleBrowserUpgrade(request);
      if (response.status === 101) this.ctx.waitUntil(this.openSandboxStatusSubscription());
      return response;
    }
    if (pathname === '/terminal/wrapper') {
      return this.terminals.handleWrapperUpgrade(request);
    }
    if (pathname !== '/stream') return new Response('Not found', { status: 404 });
    if (this.registration === null) return new Response('Session not found', { status: 404 });
    const requestedKiloSessionId = url.searchParams.get('kiloSessionId');
    if (
      requestedKiloSessionId !== null &&
      requestedKiloSessionId !== this.registration.spec.kiloSessionId
    )
      return new Response('Session not found', { status: 404 });
    if (url.searchParams.get('sandboxStatus') === 'true') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
        return new Response('Expected WebSocket upgrade', { status: 426 });
      const sandboxId = this.registration.sandboxId;
      const statusRequest = this.sandboxStatusStreamRequest(this.registration);
      if (statusRequest === null) return new Response('Sandbox unavailable', { status: 503 });
      const utsHeaders = utsSocketHeaderState(request.headers);
      if (utsHeaders.kind === 'invalid') return new Response('Unauthorized', { status: 401 });
      const utsSocket = utsHeaders.kind === 'valid' ? utsHeaders.record : null;
      try {
        const sandboxPeer = this.sandboxPeerFor(sandboxId);
        if (sandboxPeer === null) throw new Error('Sandbox unavailable');
        const headers = new Headers(statusRequest.headers);
        const statusUrl = new URL(statusRequest.url);
        if (utsSocket !== null) {
          setUtsSocketHeaders(headers, utsSocket);
        } else if (url.searchParams.has('ticket')) {
          // The public route requires a ticket. Without a UTS session nothing can recheck this
          // viewer, so its socket ends here and the viewer reopens it with a new ticket. The Kilo
          // facade opens this stream with no ticket and rechecks its own caller.
          statusUrl.searchParams.set(
            'viewerExpiresAt',
            String(Date.now() + UTS_SOCKET_MAX_UNCHECKED_MS)
          );
        }
        return await sandboxPeer.fetch(new Request(statusUrl, { headers }));
      } catch {
        return new Response('Sandbox unavailable', { status: 503 });
      }
    }
    try {
      // Replay ends with bootstrap.complete, so history must land before the replay starts.
      await this.ensureClientHistory();
    } catch (error) {
      // The live stream does not need old history; hydration resumes on the next read.
      logger
        .withFields({ sessionId: this.sessionId, error: errorMessage(error) })
        .warn('Session history hydration failed before stream connect');
    }
    if (this.registration === null) return new Response('Session not found', { status: 404 });
    // Replay sends the stored part row; later deltas must extend all text sent before it.
    this.partText.flush();
    const response = this.streamHandler().handleStreamRequest(request);
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket')
      this.ctx.waitUntil(this.openSandboxStatusSubscription());
    return response;
  }

  /** The sandbox DO status-stream upgrade for this session, or null when unavailable. */
  private sandboxStatusStreamRequest(
    registration: ControlPlaneSessionRegistration
  ): Request | null {
    // The registration carries the owner even before metadata hydration, as the
    // live-state publication path does.
    const ownerId = this.metadata?.identity.userId ?? registration.credentials.userId;
    const url = new URL('https://sandbox.internal/status-stream');
    url.searchParams.set('sessionId', this.sessionId);
    url.searchParams.set('ownerId', ownerId);
    const identity = statusWorkspaceIdentity(registration);
    if (identity !== null) {
      url.searchParams.set('workspaceId', identity.workspaceId);
      url.searchParams.set('directory', identity.directory);
      if (identity.orgId !== undefined) url.searchParams.set('orgId', identity.orgId);
    }
    return new Request(url, { headers: { Upgrade: 'websocket' } });
  }

  /**
   * Keeps one status stream open while a browser chat socket exists and
   * republishes every frame on the user socket. An outbound WebSocket is not
   * hibernatable, so this exists only while a chat is open: it is closed when
   * the last stream socket closes and on teardown.
   */
  /**
   * A chat stream socket is the only reason to hold the outbound status proxy:
   * an outbound WebSocket is not hibernatable, so opening one for a bare
   * bootstrap read would keep this object active after the user left.
   */
  private hasAttendingSandboxSocket(): boolean {
    return (
      this.ctx.getWebSockets('stream').some(socket => socket.readyState === WebSocket.OPEN) ||
      hasBrowserTerminalSocket(this.ctx)
    );
  }

  private async openSandboxStatusSubscription(options: { reopen?: boolean } = {}): Promise<void> {
    if (!this.hasAttendingSandboxSocket()) return;
    if (this.sandboxStatusSubscription !== null || this.sandboxStatusSubscriptionOpening) return;
    if (!options.reopen) this.sandboxStatusReopenAttempted = false;
    const registration = this.registration;
    if (registration === null) return;
    const peer = this.sandboxPeerFor(registration.sandboxId);
    const statusRequest = this.sandboxStatusStreamRequest(registration);
    if (peer === null || statusRequest === null) return;
    const controller = new AbortController();
    const attempt = peer.fetch(new Request(statusRequest, { signal: controller.signal }));
    const openDeadlineMs = this.sessionTimers().sandboxStatusOpenDeadlineMs;
    this.sandboxStatusSubscriptionOpening = true;
    try {
      const response = await withTimeout(
        attempt,
        openDeadlineMs,
        'Sandbox status stream open timed out'
      );
      const socket = response.webSocket;
      if (!socket) {
        if (response.status === SANDBOX_STATUS_NOT_ALLOCATED) {
          logger
            .withFields({
              event: 'cloud_sandbox_status_proxy',
              outcome: 'not_allocated',
              sessionId: this.sessionId,
            })
            .info('Sandbox status stream waits for an allocation');
          return;
        }
        logger
          .withFields({
            event: 'cloud_sandbox_status_proxy',
            outcome: 'unavailable',
            sessionId: this.sessionId,
            status: response.status,
          })
          .warn('Sandbox status stream unavailable');
        return;
      }
      socket.accept();
      // The last chat socket can close while the upgrade is in flight; a proxy
      // that opens after that must not outlive its reason.
      if (!this.hasAttendingSandboxSocket()) {
        socket.close(1000, 'No attending workspace client');
        return;
      }
      this.sandboxStatusSubscription = socket;
      const onMessage = (event: MessageEvent) => this.onSandboxStatusFrame(event.data);
      const forget = (reason: string) => {
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('close', onClose);
        socket.removeEventListener('error', onError);
        const wasCurrent = this.sandboxStatusSubscription === socket;
        if (wasCurrent) this.sandboxStatusSubscription = null;
        try {
          socket.close(1001, reason);
        } catch {
          // The peer may already have closed it.
        }
        if (wasCurrent) this.scheduleSandboxStatusReopen();
      };
      const onClose = () => forget('Status stream closed');
      const onError = () => forget('Status stream error');
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
      socket.addEventListener('error', onError);
    } catch {
      // A timed-out upgrade can still resolve later. Its socket would otherwise
      // stay open at the Sandbox DO with nobody to accept or close it.
      controller.abort();
      void attempt
        .then(late => {
          const socket = late.webSocket;
          if (!socket) return;
          try {
            socket.accept();
          } catch {
            // The peer may already have closed it.
          }
          try {
            socket.close(1000, 'Status stream open timed out');
          } catch {
            // Already closed by the peer.
          }
        })
        .catch(() => undefined);
      logger
        .withFields({
          event: 'cloud_sandbox_status_proxy',
          outcome: 'open_failed',
          sessionId: this.sessionId,
        })
        .warn('Sandbox status stream open failed');
    } finally {
      this.sandboxStatusSubscriptionOpening = false;
    }
  }

  /**
   * One reopen attempt per attendance episode after the proxy closes. A proxy
   * that keeps closing must not refetch every window; the bootstrap read on
   * focus, user-socket reconnect or mount converges it after this attempt.
   */
  private scheduleSandboxStatusReopen(): void {
    if (this.sandboxStatusReopenAttempted) return;
    if (this.sandboxStatusRetryTimer !== null) return;
    if (!this.hasAttendingSandboxSocket()) return;
    this.sandboxStatusReopenAttempted = true;
    const reopenDelayMs = this.sessionTimers().sandboxStatusReopenDelayMs;
    const retry = new Promise<boolean>(resolve => {
      this.sandboxStatusRetryResolve = resolve;
      this.sandboxStatusRetryTimer = setTimeout(() => {
        this.sandboxStatusRetryTimer = null;
        this.sandboxStatusRetryResolve = null;
        resolve(true);
      }, reopenDelayMs);
    });
    this.ctx.waitUntil(
      retry.then(fire => (fire ? this.openSandboxStatusSubscription({ reopen: true }) : undefined))
    );
  }

  /**
   * Cancels the pending reopen and settles its waitUntil task. The timer is the
   * only other resolver, so a cleared timer would leave that task pending.
   */
  private cancelSandboxStatusReopen(): void {
    if (this.sandboxStatusRetryTimer === null) return;
    clearTimeout(this.sandboxStatusRetryTimer);
    this.sandboxStatusRetryTimer = null;
    const resolve = this.sandboxStatusRetryResolve;
    this.sandboxStatusRetryResolve = null;
    resolve?.(false);
  }

  private onSandboxStatusFrame(data: unknown): void {
    if (typeof data !== 'string') return;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      logger
        .withFields({
          event: 'cloud_sandbox_status_proxy',
          outcome: 'invalid_frame',
          sessionId: this.sessionId,
        })
        .warn('Sandbox status frame was not JSON');
      return;
    }
    if (
      typeof frame !== 'object' ||
      frame === null ||
      !('streamEventType' in frame) ||
      frame.streamEventType !== 'cloud.sandbox.status' ||
      !('data' in frame)
    )
      return;
    const parsed = SandboxStatusSnapshotSchema.safeParse(frame.data);
    if (!parsed.success) {
      logger
        .withFields({
          event: 'cloud_sandbox_status_proxy',
          outcome: 'invalid_frame',
          sessionId: this.sessionId,
        })
        .warn('Sandbox status frame failed validation');
      return;
    }
    this.liveState.publishSandboxStatus(
      parsed.data,
      statusWorkspaceIdentity(this.registration)?.workspaceId ?? null
    );
    this.dispatchStreamEvent({
      id: 0,
      execution_id: '',
      session_id: this.sessionId,
      stream_event_type: 'cloud.sandbox.status',
      payload: JSON.stringify(parsed.data),
      timestamp: Date.now(),
    });
  }

  private closeSandboxStatusSubscriptionIfIdle(): void {
    if (this.hasAttendingSandboxSocket()) return;
    this.cancelSandboxStatusReopen();
    const socket = this.sandboxStatusSubscription;
    this.sandboxStatusSubscription = null;
    socket?.close(1000, 'No attending workspace client');
  }

  /**
   * The stream is one-way; the hibernatable socket attachment holds the client
   * filters, so close/error only need to exist for the runtime's lifecycle.
   * Terminal sockets share these handlers; the bridge ignores attachments it
   * does not own.
   */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.initialized;
    await this.terminals.handleMessage(ws, message);
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean
  ): Promise<void> {
    await this.initialized;
    await this.terminals.handleClose(ws, code, reason, wasClean);
    this.closeSandboxStatusSubscriptionIfIdle();
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.initialized;
    await this.terminals.handleError(ws, error);
    this.closeSandboxStatusSubscriptionIfIdle();
  }

  private utsSocketAlarmAt(): number | null {
    const streamSockets = this.ctx.getWebSockets('stream');
    const at = Math.min(
      nextUtsSocketAlarm(streamSockets) ?? Infinity,
      nextStreamViewerAlarm(streamSockets) ?? Infinity,
      nextUtsSocketAlarm(this.ctx.getWebSockets('terminal')) ?? Infinity
    );
    return Number.isFinite(at) ? at : null;
  }

  private async armUtsSocketAlarm(): Promise<void> {
    const at = this.utsSocketAlarmAt();
    if (at === null) return;
    const existing = await this.ctx.storage.getAlarm();
    if (this.ctx.storage.kv.get(MAINTENANCE_ALARM_AT_KEY) === undefined) {
      saveMaintenanceAlarmAt(this.ctx.storage, isStalePastAlarm(existing) ? null : existing);
    }
    if (shouldReplaceAlarm(existing, at)) await this.ctx.storage.setAlarm(at);
  }

  private async recheckUtsSocketLiveness(): Promise<void> {
    const check = this.utsSocketRevocationChecker();
    const streamSockets = this.ctx.getWebSockets('stream');
    try {
      closeExpiredStreamViewers(streamSockets);
      await Promise.all([
        recheckUtsSockets(streamSockets, check),
        recheckUtsSockets(this.ctx.getWebSockets('terminal'), check),
      ]);
    } finally {
      // A server-initiated close delivers no webSocketClose event, and sockets
      // can also close lazily on send/replay checks outside this pass.
      this.closeSandboxStatusSubscriptionIfIdle();
    }
  }

  private utsSocketRevocationChecker(): UtsSocketRevocationChecker {
    return record =>
      checkUtsSocketRevocation(this.env, promise => this.ctx.waitUntil(promise), record);
  }

  private streamHandler() {
    return createStreamHandler(this.ctx, this.eventQueries, this.sessionId, {
      deriveCloudStatus: async () => this.deriveCloudStatus(),
      deriveHostedStorageLimit: () => readHostedRefusal(this.ctx.storage.kv) !== undefined,
      deriveQueuedMessages: async () => this.deriveQueuedMessages(),
      deriveSessionStatus: async () => this.deriveSessionStatus(),
      readPendingInteractions: () => this.readPendingInteractions(),
      getAvailableCommands: async () => this.availableCommands,
      getSandboxStatus: () => this.getSandboxStatus(),
      getPreparationSnapshots: async () => getPreparationSnapshots(this.eventQueries),
      getUpdateCursor: () => this.eventQueries.getUpdateCursor(),
      getAncillaryBootstrap: async () => this.eventQueries.readAncillaryBootstrap(),
      checkUtsRevoked: this.utsSocketRevocationChecker(),
      armUtsSocketAlarm: () => this.armUtsSocketAlarm(),
    });
  }

  private async applyView(
    view: ControlPlaneRouteView,
    pass = this.transportPass(),
    allowStopRetry = true
  ): Promise<void> {
    const previous = this.route;
    if (view.state === 'unknown' && view.stopEpoch !== undefined) {
      const retiredAttemptId = previous.state === 'unknown' ? undefined : previous.attemptId;
      if (view.stopEpoch > this.workspaceStop.epoch) {
        await this.settleWorkspaceStop(view.stopEpoch, view.stopAt ?? Date.now(), retiredAttemptId);
      }
      if (allowStopRetry && this.messages.some(message => message.state === 'queued')) {
        const prepared = await this.prepareSandbox(pass);
        if (prepared !== null) await this.applyView(prepared, pass, false);
        return;
      }
      if (view.stopEpoch > this.workspaceStop.epoch) return;
    }
    if (view.state === 'failed') await this.captureQueuedRouteContainer(view);
    const previousAttemptId = previous.state === 'unknown' ? undefined : previous.attemptId;
    const nextAttemptId = view.state === 'unknown' ? undefined : view.attemptId;
    if (
      previous.state !== view.state ||
      previousAttemptId !== nextAttemptId ||
      (view.state === 'failed' && (previous.state !== 'failed' || previous.reason !== view.reason))
    ) {
      logControlDiagnostic('session_route_view', {
        sessionId: this.sessionId,
        from: previous.state,
        to: view.state,
        fromAttemptId: previousAttemptId,
        toAttemptId: nextAttemptId,
        reason: view.state === 'failed' ? view.reason : undefined,
        subtype: view.state === 'failed' ? view.subtype : undefined,
        queuedMessages: this.messages.filter(message => message.state === 'queued').length,
        acceptedMessages: this.messages.filter(message => message.state === 'accepted').length,
      });
    }
    const route = persistedRouteView(view, previous);
    await this.persistRoute(route);
    // The route leaves `unknown` only after the sandbox claimed this chat's owner,
    // so an open chat can receive live status from that point without waiting for
    // a bootstrap read or a new stream socket.
    if (previous.state === 'unknown' && view.state !== 'unknown')
      this.ctx.waitUntil(this.openSandboxStatusSubscription());
    if (
      (route.state === 'ready' || route.state === 'failed') &&
      previousAttemptId !== route.attemptId &&
      readPreparationAttempt(this.eventQueries, route.attemptId) === null
    ) {
      const trigger = oldestOpenMessage(this.messages, 'queued');
      if (trigger !== undefined) {
        this.logStartupFinished(
          route.attemptId,
          route.state === 'ready'
            ? { status: 'completed' }
            : { status: 'failed', safeError: immediateFailureText(route.reason) },
          Date.now(),
          trigger.createdAt,
          undefined,
          route.state === 'failed' ? route.reason : undefined
        );
      }
    }
    if (route.state === 'preparing' || route.state === 'reconnecting') {
      await this.clearTransportRecovery();
    }
    switch (route.state) {
      case 'unknown':
        this.finalizePreparingRoute(previous, {
          status: 'failed',
          safeError: 'Preparation did not complete',
        });
        this.finishWorktreePreparation();
        return;
      case 'reconnecting':
        // The route is ready with no socket: prep is done, close the row.
        this.finalizePreparingRoute(previous, { status: 'completed' });
        this.finishWorktreePreparation();
        return;
      case 'preparing': {
        // A new route attempt supersedes the previous one's open row.
        if (previous.state === 'preparing' && previous.attemptId !== route.attemptId) {
          this.finalizeAttempt(previous.attemptId, {
            status: 'failed',
            safeError: 'Preparation did not complete',
          });
        }
        // Suppress captures while the route prepares; a capture runs after
        // attach (`ready`), like the legacy preparation hooks.
        this.worktreePreparationGeneration = this.worktreeChanges.beginPreparation();
        const publicStep = publicPreparationStep(route.step) ?? 'workspace_setup';
        this.emitCloudStatus({ type: 'preparing', step: publicStep });
        const head = oldestOpenMessage(this.messages, 'queued');
        // A stepless repeat of an open attempt (a repeated `prepare`) carries
        // its step forward and must not overwrite the step's live detail.
        const stepless = view.state === 'preparing' && view.step === undefined;
        if (
          head !== undefined &&
          (!stepless || readPreparationAttempt(this.eventQueries, route.attemptId) === null)
        ) {
          this.clearSetupOutputState(route.attemptId);
          this.preparationRecorder(route.attemptId, head.messageId).onProgress(
            publicStep,
            (view.state === 'preparing' ? view.detail : undefined) ??
              (route.step === undefined
                ? 'Preparing environment'
                : PREPARING_STEP_MESSAGE[route.step]),
            view.state === 'preparing' ? view.snapshotCapturedAt : undefined
          );
        }
        return;
      }
      case 'ready': {
        if (
          this.hasFactoryGrant() &&
          (previous.state === 'preparing' ||
            (previous.state === 'failed' &&
              previous.reason === 'factory_authorization_unavailable'))
        ) {
          this.ctx.storage.kv.delete(FACTORY_SANDBOX_RETRY_KEY);
        }
        // Persist before the post-attach capture is scheduled, so the deliver RPC
        // is not delayed behind a storage write and the prompt still goes first.
        await this.persistQueuedContainer(route.container);
        // The attempt's preparation is done before its messages are delivered.
        if (this.worktreePreparationGeneration !== undefined) {
          this.worktreeChanges.attached(this.worktreePreparationGeneration);
          this.worktreePreparationGeneration = undefined;
        }
        this.finalizePreparingRoute(previous, { status: 'completed' });
        this.emitCloudStatus({ type: 'ready' });
        await this.deliverQueued(pass);
        return;
      }
      case 'failed': {
        this.finishWorktreePreparation();
        logger
          .withFields({
            sessionId: this.sessionId,
            attemptId: route.attemptId,
            reason: route.reason,
            ...(route.subtype === undefined ? {} : { subtype: route.subtype }),
          })
          .warn('Control-plane workspace preparation failed');
        // The reviewed opt-in subtype and the actionable stack-update code
        // project their copy; every other reason keeps the legacy raw code.
        const failureText =
          specificWorkspaceSubtypeMessage(route.subtype) ?? immediateFailureText(route.reason);
        this.finalizePreparingRoute(
          previous,
          { status: 'failed', safeError: failureText },
          route.reason
        );
        if (
          route.reason === 'factory_authorization_unavailable' &&
          this.hasFactoryGrant() &&
          this.messages.some(message => message.state === 'queued')
        ) {
          const retry = this.factorySandboxRetry();
          if (retry !== undefined && retry.expiresAt <= Date.now()) {
            await this.denyFactoryWork(FACTORY_UNAVAILABLE);
            return;
          }
          if (retry === undefined) this.scheduleFactorySandboxRetry();
          await this.endTransportWindow();
          return;
        }
        this.emitCloudStatus({ type: 'error', message: failureText });
        await this.settleMessages(
          openMessages(this.messages).map(message => message.messageId),
          'failed',
          route.reason,
          route.subtype === undefined ? undefined : { workspaceSubtype: route.subtype },
          'coordinator',
          route.billingFailure
        );
        return;
      }
    }
  }

  /** Close the previous route's open preparation row when the route leaves it. */
  private finalizePreparingRoute(
    previous: ControlPlaneRouteView,
    outcome: PreparationOutcome,
    diagnosticReason?: string
  ): void {
    if (previous.state !== 'preparing') return;
    this.finalizeAttempt(previous.attemptId, outcome, diagnosticReason);
  }

  /** Clears a `preparing` state that did not reach `ready` (spec §10 hooks). */
  private finishWorktreePreparation(): void {
    if (this.worktreePreparationGeneration === undefined) return;
    this.worktreeChanges.finishPreparation(this.worktreePreparationGeneration);
    this.worktreePreparationGeneration = undefined;
  }

  private async deliverQueued(pass = this.transportPass()): Promise<void> {
    // The bot stop read is a storage round trip, so keep it off the non-bot path:
    // the post-attach capture is scheduled beside this delivery and must not win.
    if (this.metadata?.auth.botRuntime === true && (await this.isBotStopped())) return;
    if (await this.failRetiredPendingMessages()) return;
    const queued = this.messages.filter(message => message.state === 'queued');
    if (queued.length === 0) return;
    const factory = this.hasFactoryGrant();
    const retry = this.factoryDeliveryRetry();
    if (retry !== undefined) {
      const now = Date.now();
      if (retry.expiresAt <= now) {
        if (retry.key === FACTORY_COMPUTE_RETRY_KEY) {
          await this.failComputeAdmissionQueued();
        } else {
          await this.denyFactoryWork(FACTORY_UNAVAILABLE);
        }
        return;
      }
      if (retry.dueAt > now) return;
    }
    if (factory && !(await this.allowFactoryWork(pass))) return;
    const peer = this.sandboxPeer();
    if (peer === null) {
      await this.scheduleTransportRecovery(pass);
      return;
    }
    const routeContainer = this.route.state === 'unknown' ? undefined : this.route.container;
    const wakeup = this.wakeups.latest();
    const pendingWakeupMessageId =
      wakeup?.state === 'pending' ? this.wakeups.pendingMessageId() : null;
    const wakeupInstruction =
      wakeup?.state === 'pending' && this.cloudWakeupEnabled()
        ? cloudWakeupInstruction(wakeup)
        : null;
    let result: ControlPlaneDeliverResult;
    // Non-factory sandbox-v1 deliveries still run compute admission inside the
    // Sandbox DO, so extend the RPC deadline by that admission budget as well.
    const admissionTimeoutMs = factory
      ? FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS
      : this.metadata?.identity.createdOnPlatform === 'sandbox-v1'
        ? COMPUTE_ADMISSION_TIMEOUT_MS
        : 0;
    const deadlineAt = pass.deadlineAt + admissionTimeoutMs;
    const payload: ControlPlaneDeliverPayload = {
      sessionId: this.sessionId,
      messages: queued.map(message => {
        if (wakeup === null) return message.intent;
        const firing = this.wakeups.isWakeupMessage(message.messageId);
        return {
          ...message.intent,
          wakeup: {
            instruction: message.messageId === pendingWakeupMessageId ? null : wakeupInstruction,
            ...(firing ? { firing: true as const } : {}),
          },
        };
      }),
      ...(routeContainer?.allocationId === undefined
        ? {}
        : { allocationId: routeContainer.allocationId }),
    };
    try {
      const capability = this.sandboxCapability('deliver');
      result = await withCallScope({ deadlineAt }, () =>
        (this.sandboxPeer(deadlineAt) ?? peer).deliver(payload, ...capability)
      );
    } catch {
      await this.scheduleTransportRecovery(pass);
      return;
    }
    markAnswered(pass);
    if (result === 'compute_admission_unavailable' && factory) {
      const computeRetry = this.factorySandboxRetry(FACTORY_COMPUTE_RETRY_KEY);
      this.ctx.storage.kv.delete(FACTORY_SANDBOX_RETRY_KEY);
      if (computeRetry !== undefined && computeRetry.expiresAt <= Date.now()) {
        await this.failComputeAdmissionQueued();
      } else {
        this.scheduleFactorySandboxRetry(computeRetry?.expiresAt, FACTORY_COMPUTE_RETRY_KEY);
        await this.endTransportWindow();
      }
      return;
    }
    if (result === 'factory_authorization_unavailable' && factory) {
      this.scheduleFactorySandboxRetry(
        retry?.key === FACTORY_SANDBOX_RETRY_KEY ? retry.expiresAt : undefined
      );
      await this.endTransportWindow();
      return;
    }
    if (retry?.key === FACTORY_SANDBOX_RETRY_KEY && result !== 'not_ready')
      this.ctx.storage.kv.delete(FACTORY_SANDBOX_RETRY_KEY);
    if (result === 'factory_authorization_denied' && factory) {
      await this.denyFactoryWork();
      return;
    }
    if (result === 'sent') {
      const now = Date.now();
      const reduction = acceptMessages(
        this.messages,
        queued.map(message => message.messageId),
        now
      );
      this.messages = reduction.messages;
      await this.persistMessages(reduction.changed);
      for (const message of reduction.changed) {
        this.emitSent(message);
        logControlDiagnostic('session_message_committed', {
          sessionId: this.sessionId,
          source: 'coordinator',
          messageId: message.messageId,
          fromState: 'queued',
          toState: 'accepted',
          lifecycleEventInserted: false,
          runtimeHarness: message.container?.runtimeHarness,
        });
      }
      this.recordDeliveredRuntimeHarness();
      await this.armAlarm();
      return;
    }
    if (result === 'compute_not_entitled') {
      await this.settleMessages(
        queued.map(message => message.messageId),
        'failed',
        result
      );
      await this.endTransportWindow();
      await this.armAlarm();
      return;
    }
    if (retry?.key === FACTORY_COMPUTE_RETRY_KEY && Date.now() >= pass.deadlineAt) {
      await this.endTransportWindow();
      return;
    }
    // `not_ready`: keep them queued and act on the view `prepare` returns
    // (spec §5). A `ready` view only updates the stored route and returns: it
    // must not re-enter delivery in this task, or a write that keeps losing to
    // a ready route would recurse with no exit. The Sandbox answered, so the
    // pass ends any open recovery window. The status check, the next `send`
    // or `onRoute` retries.
    // A slow admission may have consumed the base RPC deadline before the
    // Sandbox answered, so let the follow-up prepare use the extended deadline.
    if (admissionTimeoutMs > 0 && Date.now() >= pass.deadlineAt) pass.deadlineAt = deadlineAt;
    const view = await this.prepareSandbox(pass);
    if (view === null) return;
    if (view.state === 'ready') {
      await this.persistRoute(view);
      await this.endTransportWindow();
      return;
    }
    await this.applyView(view, pass);
  }

  private factoryDeliveryRetry() {
    // A verifier outage keeps its fail-closed policy without resetting the compute deadline.
    const authorization = this.factorySandboxRetry();
    if (authorization !== undefined)
      return { ...authorization, key: FACTORY_SANDBOX_RETRY_KEY } as const;
    const compute = this.factorySandboxRetry(FACTORY_COMPUTE_RETRY_KEY);
    return compute === undefined
      ? undefined
      : ({ ...compute, key: FACTORY_COMPUTE_RETRY_KEY } as const);
  }

  private factorySandboxRetry(key: FactoryDeliveryRetryKey = FACTORY_SANDBOX_RETRY_KEY) {
    if (!this.hasFactoryGrant()) return undefined;
    const stored = this.ctx.storage.kv.get(key);
    if (stored === undefined) return undefined;
    if (!this.messages.some(message => message.state === 'queued')) {
      this.ctx.storage.kv.delete(key);
      return undefined;
    }
    // A fresh prepare can legitimately outlast the outage window. Retain the
    // deadline in case it fails for the same reason, but do not retry it while in flight.
    if (this.route.state === 'preparing') return undefined;
    return factorySandboxRetrySchema.safeParse(stored).data;
  }

  private scheduleFactorySandboxRetry(
    expiresAt = Date.now() + FACTORY_SANDBOX_RETRY_WINDOW_MS,
    key: FactoryDeliveryRetryKey = FACTORY_SANDBOX_RETRY_KEY
  ) {
    this.ctx.storage.kv.put(key, {
      dueAt: Math.min(Date.now() + ALARM_FAILURE_BACKOFF_MS, expiresAt),
      expiresAt,
    });
  }

  private async failComputeAdmissionQueued(): Promise<void> {
    await this.settleMessages(
      this.messages.filter(message => message.state === 'queued').map(message => message.messageId),
      'failed',
      'compute_admission_unavailable'
    );
    await this.endTransportWindow();
  }

  private recordDeliveredRuntimeHarness(): void {
    const runtimeHarness =
      this.route.state === 'ready' ? this.route.container?.runtimeHarness : undefined;
    if (
      runtimeHarness === undefined ||
      this.registration === null ||
      this.metadata === null ||
      this.env.SESSION_INGEST === undefined
    )
      return;
    this.runtimeHarnessRecorder.record({
      sessionId: this.registration.spec.kiloSessionId,
      kiloUserId: this.metadata.identity.userId,
      cloudAgentSessionId: this.sessionId,
      runtimeHarness,
    });
  }

  private async persistQueuedContainer(
    container: CloudAgentRunContainer | undefined
  ): Promise<void> {
    if (container === undefined) return;
    const captured = this.messages
      .filter(message => message.state === 'queued')
      .map(message => ({ ...message, container }));
    if (captured.length === 0) return;
    await this.persistMessages(captured);
    const byId = new Map(captured.map(message => [message.messageId, message]));
    this.messages = this.messages.map(message => byId.get(message.messageId) ?? message);
  }

  private async captureQueuedRouteContainer(view: ControlPlaneRouteUpdate): Promise<void> {
    if (view.state === 'unknown') return;
    const previous = this.route;
    if (previous.state === 'failed' && previous.attemptId === view.attemptId) return;
    // A terminal view may describe a replacement, not the allocation that attempted this work.
    const container =
      previous.state === 'unknown' || previous.state === 'failed'
        ? view.container
        : (previous.container ??
          (previous.attemptId === view.attemptId ? view.container : undefined));
    await this.persistQueuedContainer(container);
  }

  private async failRetiredPendingMessages(): Promise<boolean> {
    if (this.metadata === null) return false;
    const reason = retiredRuntimeMessage(this.metadata);
    if (reason === null) return false;
    await this.settleMessages(
      openMessages(this.messages).map(message => message.messageId),
      'failed',
      reason
    );
    this.finishWorktreePreparation();
    return true;
  }

  private async prepareSandbox(pass = this.transportPass()): Promise<ControlPlaneRouteView | null> {
    if (await this.isBotStopped()) return null;
    if (await this.failRetiredPendingMessages()) return null;
    const retry = this.factorySandboxRetry();
    if (retry !== undefined) {
      const now = Date.now();
      if (retry.expiresAt <= now) {
        await this.denyFactoryWork(FACTORY_UNAVAILABLE);
        return null;
      }
      if (retry.dueAt > now) return null;
    }
    if (this.hasFactoryGrant() && !(await this.allowFactoryWork(pass))) return null;
    const peer = this.sandboxPeer();
    const registration = this.registration;
    if (registration === null) return null;
    if (peer === null) {
      await this.scheduleTransportRecovery(pass);
      return null;
    }
    // A Stop refuses work created before its wall clock; a later message is new intent.
    const intent = oldestOpenMessage(this.messages, 'queued');
    try {
      const view = await withCallScope({ deadlineAt: pass.deadlineAt }, async () =>
        (this.sandboxPeer(pass.deadlineAt) ?? peer).prepare({
          spec: { ...registration.spec, worktreeRecovery: await this.worktreeChanges.recovery() },
          credentials: registration.credentials,
          ...(registration.sandboxSelection
            ? { sandboxSelection: registration.sandboxSelection }
            : {}),
          ...(registration.environment ? { environment: registration.environment } : {}),
          ...(registration.profileId ? { profileId: registration.profileId } : {}),
          stopEpoch: this.workspaceStop.epoch,
          ...(intent === undefined ? {} : { intentAt: intent.createdAt }),
        })
      );
      markAnswered(pass);
      return view;
    } catch {
      // `unknown` must come only from the Sandbox, never from a transport error.
      await this.scheduleTransportRecovery(pass);
      return null;
    }
  }

  private async recoverQueued(
    pass: TransportPass,
    ownerHint?: ControlPlaneRouteUpdate
  ): Promise<void> {
    if (await this.failRetiredPendingMessages()) return;
    if (!this.messages.some(message => message.state === 'queued')) return;
    let view = await this.readSandboxView(pass);
    if (view === null) return;
    // Without a hint, the same preparing or reconnecting attempt changes nothing.
    // Applying it again would repeat its status and could lose the step detail.
    if (
      ownerHint === undefined &&
      (view.state === 'preparing' || view.state === 'reconnecting') &&
      this.route.state === view.state &&
      this.route.attemptId === view.attemptId
    ) {
      return;
    }
    if (
      ownerHint?.state === 'lost' &&
      ownerHint.attemptId === this.currentAttemptId() &&
      (view.state === 'unknown' || view.attemptId !== ownerHint.attemptId)
    ) {
      await this.settleMessages(
        this.messages
          .filter(message => message.state === 'accepted')
          .map(message => message.messageId),
        'failed',
        ownerHint.reason,
        undefined,
        'coordinator',
        ownerHint.billingFailure
      );
    }
    if (ownerHint && view.state !== 'unknown' && view.attemptId !== this.currentAttemptId()) {
      pass.scheduleRecovery = true;
    }
    if (
      view.state === 'unknown' ||
      (view.state === 'failed' &&
        this.route.state === 'failed' &&
        view.attemptId === this.route.attemptId &&
        view.reason === this.route.reason)
    ) {
      const prepared = await this.prepareSandbox(pass);
      if (prepared === null) return;
      if (
        prepared.state === 'failed' &&
        this.route.state === 'failed' &&
        prepared.attemptId === this.route.attemptId &&
        prepared.reason === this.route.reason
      ) {
        await this.endTransportWindow();
        return;
      }
      view = prepared;
    }
    if (
      ownerHint?.state === 'preparing' &&
      view.state === 'preparing' &&
      ownerHint.attemptId === view.attemptId
    ) {
      view = ownerHint;
    } else if (
      ownerHint?.state === 'failed' &&
      view.state === 'failed' &&
      ownerHint.attemptId === view.attemptId &&
      ownerHint.reason === view.reason
    ) {
      view = ownerHint;
    }
    await this.applyView(view, pass);
  }

  private async readSandboxView(pass: TransportPass): Promise<ControlPlaneRouteView | null> {
    if (await this.failRetiredPendingMessages()) return null;
    const peer = this.sandboxPeer();
    if (peer === null) {
      await this.scheduleTransportRecovery(pass);
      return null;
    }
    try {
      const status = await withCallScope({ deadlineAt: pass.deadlineAt }, () =>
        (this.sandboxPeer(pass.deadlineAt) ?? peer).status({ sessionId: this.sessionId })
      );
      markAnswered(pass);
      if (status.workspaceStopEpoch > this.workspaceStop.epoch) {
        const localAttempt = this.route.state === 'unknown' ? undefined : this.route.attemptId;
        const authoritativeRetired =
          localAttempt !== undefined &&
          (status.view.state === 'unknown' || status.view.attemptId !== localAttempt);
        // The route the status names survived the Stop: it keeps its attempt and grant.
        await this.settleWorkspaceStop(
          status.workspaceStopEpoch,
          status.workspaceStopAt,
          authoritativeRetired ? localAttempt : undefined,
          status.view.state === 'unknown' ? undefined : status.view.attemptId
        );
        return this.messages.some(message => message.state === 'queued')
          ? { state: 'unknown' }
          : null;
      }
      return controlPlaneRouteViewSchema.parse(status.view);
    } catch {
      await this.scheduleTransportRecovery(pass);
      return null;
    }
  }

  private transportPass(scheduleRecovery = true): TransportPass {
    return { deadlineAt: Date.now() + this.sessionTimers().sandboxRpcDeadlineMs, scheduleRecovery };
  }

  /**
   * Arms the next recovery pass after a pass that the Sandbox did not answer.
   * The window of unanswered passes is bounded (spec "Queued transport recovery"):
   * at its end, queued work fails with a specific reason, not at the backstop.
   */
  private async scheduleTransportRecovery(pass: TransportPass): Promise<void> {
    pass.outcome = 'unanswered';
    const current = this.transportRecovery;
    if (
      !pass.scheduleRecovery ||
      (current?.since !== undefined && current !== pass.recovery) ||
      !this.messages.some(message => message.state === 'queued')
    )
      return;
    const now = Date.now();
    const since = pass.recovery?.since ?? now;
    const next = nextTransportRecovery(since, now, this.sessionTimers());
    logControlDiagnostic(
      'session_transport_recovery',
      {
        sessionId: this.sessionId,
        outcome: next === null ? 'exhausted' : 'scheduled',
        unansweredMs: now - since,
        nextDueAt: next?.dueAt,
      },
      next === null ? 'warn' : 'info'
    );
    if (next === null) {
      await this.failUnansweredQueued();
      return;
    }
    await this.ctx.storage.put(TRANSPORT_RECOVERY_KEY, next);
    this.transportRecovery = next;
    await this.armAlarm();
  }

  /**
   * Fails queued work when recovery passes stayed unanswered for the whole
   * window. Accepted work keeps its own backstop: the runtime may still own it.
   */
  private async failUnansweredQueued(): Promise<void> {
    const reason = SANDBOX_UNREACHABLE;
    if (this.route.state === 'preparing') {
      this.finalizeAttempt(this.route.attemptId, { status: 'failed', safeError: reason });
    }
    this.finishWorktreePreparation();
    await this.captureQueuedRouteContainer(this.route);
    // A ready route may still run accepted work, so its status stays ready.
    if (this.route.state !== 'ready' && this.route.state !== 'reconnecting') {
      this.emitCloudStatus({ type: 'error', message: reason });
    }
    await this.settleMessages(
      this.messages.filter(message => message.state === 'queued').map(message => message.messageId),
      'failed',
      reason
    );
  }

  /**
   * The Sandbox answered, but the pass could not make progress. An answer ends
   * the window of unanswered passes; queued work keeps the slow status check.
   */
  private async endTransportWindow(): Promise<void> {
    if (this.transportRecovery?.since !== undefined) await this.clearTransportRecovery();
    await this.armAlarm();
  }

  private async clearTransportRecovery(): Promise<void> {
    if (this.transportRecovery === null) return;
    await this.ctx.storage.delete(TRANSPORT_RECOVERY_KEY);
    this.transportRecovery = null;
  }

  private sandboxCapability(
    method: 'deliver' | 'abort' | 'answer' | 'release'
  ): [capability?: string] {
    const sandboxId = this.registration?.sandboxId ?? '';
    return doCapabilityArgs(this.env, 'SandboxControl', method, sandboxId);
  }

  private sandboxPeer(deadlineAt?: number): ControlPlaneSandboxPeer | null {
    const sandboxId = this.registration?.sandboxId;
    if (sandboxId === undefined) return null;
    const options =
      deadlineAt === undefined ? undefined : { retry: stubRetryForDeadline(deadlineAt) };
    return this.sandboxPeerFor(sandboxId, options);
  }

  private resolveSandboxPeer(
    sandboxId: string,
    options?: DurableObjectNamespaceGetDurableObjectOptions
  ): ControlPlaneSandboxPeer | null {
    const namespace = sandboxControlPeerNamespace<ControlPlaneSandboxPeer>(this.env);
    return namespace === undefined ? null : namespace.getByName(sandboxId, options);
  }

  /**
   * The preparation attempt id is the route attempt id (spec §10); the trigger
   * is the oldest queued message. The recorder owns step continuity and the
   * materialized attempt snapshots that a stream reconnect replays.
   */
  /** Persist pending setup output and drop its cached step resolution for an attempt. */
  private clearSetupOutputState(attemptId: string): void {
    this.preparationOutputBuffer.invalidateAttempt(attemptId);
    const prefix = `${attemptId}\u0000`;
    for (const key of this.setupOutputSteps.keys()) {
      if (key.startsWith(prefix)) this.setupOutputSteps.delete(key);
    }
  }

  /** Drop all buffered preparation output without writing it back. */
  private cancelPreparationOutput(): void {
    this.preparationOutputBuffer.cancel();
    this.setupOutputSteps.clear();
  }

  private rememberSetupOutputStep(
    mappingKey: string,
    value: { stepId: string; triggerMessageId: string; step: PreparingStep }
  ): void {
    this.setupOutputSteps.delete(mappingKey);
    this.setupOutputSteps.set(mappingKey, value);
    while (this.setupOutputSteps.size > PREPARATION_OUTPUT_CACHE_MAX_ENTRIES) {
      const oldestKey = this.setupOutputSteps.keys().next().value;
      if (oldestKey === undefined) break;
      this.setupOutputSteps.delete(oldestKey);
    }
  }

  private preparationRecorder(
    attemptId: string,
    triggerMessageId: string
  ): ReturnType<typeof createPreparationProgressRecorder> {
    let recorder = this.preparationRecorders.get(attemptId);
    if (recorder === undefined) {
      recorder = createPreparationProgressRecorder({
        attemptId,
        triggerMessageId,
        sessionId: this.sessionId,
        eventQueries: this.eventQueries,
        broadcast: event => this.broadcast(event),
      });
      this.preparationRecorders.set(attemptId, recorder);
    }
    return recorder;
  }

  /**
   * Render a wrapper setup-command lifecycle event into the active preparation
   * attempt. Each command is its own `setup_command` step under the phase for
   * its kind (`setup_commands` for builds and legacy events,
   * `session_setup_commands`, `start_commands`), so the preparation UI shows
   * the numbered command, its text, its output, and its terminal state. Clients
   * derive the failed-command rows from these steps.
   */
  private recordSetupEvent(event: ControlPlaneSetupEvent): void {
    if (this.route.state !== 'preparing') return;
    const attemptId = this.route.attemptId;
    const kind = event.properties.kind;
    const phaseKey = setupCommandPhase(kind);
    const command = event.properties.command;
    const isOutput = event.type === CONTROL_PLANE_SETUP_EVENTS.output;
    const mappingKey = `${attemptId}\u0000${phaseKey}\u0000${command}`;
    if (isOutput) {
      const cached = this.setupOutputSteps.get(mappingKey);
      if (cached !== undefined) {
        const recorded = this.preparationOutputBuffer.recordOutput({
          attemptId,
          triggerMessageId: cached.triggerMessageId,
          step: cached.step,
          message: `${setupCommandLabel(kind, command, undefined)} output`,
          stepId: cached.stepId,
          output: event.properties.output,
          timestamp: Date.now(),
        });
        // A lifecycle transition could have settled the step while the mapping
        // was warm; drop it so later chunks take the validated slow path.
        if (recorded === null) this.setupOutputSteps.delete(mappingKey);
        return;
      }
      // A slow output path after eviction/no cached step: flush pending output
      // before reading so the snapshots and revision base are current.
      this.preparationOutputBuffer.flush();
    } else {
      this.clearSetupOutputState(attemptId);
    }
    const attempt = readPreparationAttempt(this.eventQueries, attemptId);
    if (attempt?.status !== 'running') return;
    let steps = readPreparationSteps(this.eventQueries, attemptId);
    let phase = steps.findLast(step => step.kind === 'phase' && (step.key as string) === phaseKey);
    const latestPhase = steps.findLast(step => step.kind === 'phase');
    if (
      phase === undefined ||
      (phase.id !== latestPhase?.id &&
        (event.type === CONTROL_PLANE_SETUP_EVENTS.started ||
          event.type === CONTROL_PLANE_SETUP_EVENTS.output))
    ) {
      this.clearSetupOutputState(attemptId);
      this.preparationRecorder(attemptId, attempt.triggerMessageId).onProgress(
        phaseKey,
        setupCommandPhaseTitle(kind)
      );
      steps = readPreparationSteps(this.eventQueries, attemptId);
      phase = steps.findLast(step => step.kind === 'phase' && (step.key as string) === phaseKey);
    }
    if (phase === undefined) return;
    const commandId = `setup_command:${command - 1}`;
    const stepId =
      phase.id === `phase:${phaseKey}` && phaseKey === 'setup_commands'
        ? commandId
        : `${phase.id}:${commandId}`;
    const existingStep = steps.find(step => step.id === stepId);
    if (existingStep !== undefined && existingStep.status !== 'running') return;
    const commandText =
      (event.type === CONTROL_PLANE_SETUP_EVENTS.started
        ? event.properties.commandText
        : undefined) ?? nonEmptyString(existingStep?.command);
    const commandCount =
      existingStep?.commandCount ??
      (event.type === CONTROL_PLANE_SETUP_EVENTS.started
        ? event.properties.commandCount
        : undefined) ??
      command;
    const base = {
      version: 2 as const,
      attemptId,
      triggerMessageId: attempt.triggerMessageId,
      revision:
        (readPreparationAttempt(this.eventQueries, attemptId)?.revision ?? attempt.revision) + 1,
      timestamp: Date.now(),
      step: phaseKey as PreparingStep,
    };
    const apply = (data: Record<string, unknown>): boolean =>
      applyControlPlanePreparingEvent({
        sessionId: this.sessionId,
        data,
        eventQueries: this.eventQueries,
        broadcast: stored => this.broadcast(stored),
      });

    if (existingStep === undefined) {
      const label = setupCommandLabel(kind, command, commandText);
      if (
        !apply({
          ...base,
          message: label,
          action: 'step_started',
          stepId,
          kind: 'setup_command',
          label,
          commandIndex: command - 1,
          commandCount,
          parentStepId: phase.id,
          ...(commandText === undefined ? {} : { command: commandText }),
        })
      )
        return;
      base.revision += 1;
    }

    if (isOutput) {
      this.rememberSetupOutputStep(mappingKey, {
        stepId,
        triggerMessageId: attempt.triggerMessageId,
        step: phaseKey as PreparingStep,
      });
      this.preparationOutputBuffer.recordOutput({
        attemptId,
        triggerMessageId: attempt.triggerMessageId,
        step: phaseKey as PreparingStep,
        message: `${setupCommandLabel(kind, command, undefined)} output`,
        stepId,
        output: event.properties.output,
        timestamp: base.timestamp,
      });
      return;
    }
    if (event.type === CONTROL_PLANE_SETUP_EVENTS.started) {
      this.rememberSetupOutputStep(mappingKey, {
        stepId,
        triggerMessageId: attempt.triggerMessageId,
        step: phaseKey as PreparingStep,
      });
    }

    if (event.type === CONTROL_PLANE_SETUP_EVENTS.finished) {
      const { exitCode, safeError } = event.properties;
      const failed = safeError !== undefined || exitCode !== 0;
      const failedMessage = safeError ?? `${setupCommandLabel(kind, command, undefined)} failed`;
      apply({
        ...base,
        message: failed ? failedMessage : `${setupCommandLabel(kind, command, undefined)} finished`,
        action: failed ? 'step_failed' : 'step_completed',
        stepId,
        ...(failed ? { safeError: failedMessage } : {}),
        exitCode,
      });
    }
  }

  /**
   * Close one route attempt's open row by persisted identity, never by a scan.
   * `diagnosticReason` is the machine reason for `session_startup_finished` when
   * the attempt's stored copy is a display sentence; it defaults to the outcome's
   * own `safeError`, which is already the machine reason.
   */
  private finalizeAttempt(
    attemptId: string,
    outcome: PreparationOutcome,
    diagnosticReason?: string
  ): void {
    this.clearSetupOutputState(attemptId);
    this.preparationRecorders.delete(attemptId);
    const attempt = readPreparationAttempt(this.eventQueries, attemptId);
    const timestamp = Date.now();
    const events = finalizePreparationAttempt(this.eventQueries, attemptId, {
      ...outcome,
      timestamp,
    });
    if (events.length > 0 && attempt !== null) {
      const trigger = this.messages.find(message => message.messageId === attempt.triggerMessageId);
      this.logStartupFinished(
        attemptId,
        outcome,
        timestamp,
        trigger?.createdAt,
        attempt.startedAt,
        diagnosticReason
      );
    }
    for (const event of events) this.broadcast(event);
  }

  private logStartupFinished(
    attemptId: string,
    outcome: PreparationOutcome,
    timestamp: number,
    admittedAt: number | undefined,
    preparationStartedAt?: number,
    diagnosticReason?: string
  ): void {
    const container =
      this.route.state !== 'unknown' && this.route.attemptId === attemptId
        ? this.route.container
        : undefined;
    // The machine reason is supplied explicitly (or is the outcome's own
    // `safeError`); it is never inferred from the current route, so a
    // replacement attempt and this attempt each keep their own reason.
    const reason =
      outcome.status === 'failed' ? (diagnosticReason ?? outcome.safeError) : undefined;
    logControlDiagnostic('session_startup_finished', {
      sessionId: this.sessionId,
      sandboxId: this.registration?.sandboxId,
      allocationId: container?.allocationId,
      attemptId,
      provider: container?.provider ?? this.registration?.sandboxSelection?.provider,
      startSource: container?.startSource,
      outcome:
        outcome.status === 'completed'
          ? 'ready'
          : reason === 'preparation_cancelled'
            ? 'cancelled'
            : reason === 'preparation_timeout'
              ? 'timeout'
              : 'failed',
      reason: reason === 'Preparation did not complete' ? 'preparation_incomplete' : reason,
      durationMs: admittedAt === undefined ? undefined : Math.max(0, timestamp - admittedAt),
      preparationMs:
        preparationStartedAt === undefined
          ? undefined
          : Math.max(0, timestamp - preparationStartedAt),
    });
  }

  /** The route attempt a notification must name (the route-view fence). */
  private currentAttemptId(): string | null {
    return this.route.state === 'unknown' ? null : this.route.attemptId;
  }

  private async settleMessages(
    messageIds: readonly string[],
    status: Extract<SessionMessageState, 'completed' | 'failed' | 'cancelled'>,
    reason: string | undefined,
    facts?: ControlPlaneReportFacts,
    source: ControlPlaneMessageSource = 'coordinator',
    billingFailure?: CustomerBillingFailure
  ): Promise<void> {
    await this.applySettlement(
      settleMessages(this.messages, messageIds, status, reason, Date.now(), billingFailure),
      facts,
      source
    );
  }

  private settlementFor(
    message: SessionMessage,
    facts: ControlPlaneReportFacts | undefined,
    answerPromptId: string
  ): MessageSettlement {
    const metadata = this.metadata;
    const settlement: MessageSettlement = {
      branch: metadata === null ? undefined : lastSeenBranch(metadata),
    };
    if (facts !== undefined) {
      const { assistantReason, providerOwnership, workspaceSubtype, gateResult } = facts;
      if (
        [assistantReason, providerOwnership, workspaceSubtype, gateResult].some(
          value => value !== undefined
        )
      ) {
        settlement.facts = { assistantReason, providerOwnership, workspaceSubtype, gateResult };
      }
    }
    const kiloSessionId = metadata?.auth.kiloSessionId;
    if (message.state === 'completed' && message.messageId === answerPromptId && kiloSessionId) {
      try {
        this.partText.flush();
        settlement.assistantMessageId =
          this.eventQueries.getAssistantAnswerMessageIdForUserMessage(
            this.sessionId,
            kiloSessionId,
            message.messageId
          ) ?? undefined;
      } catch {
        logger
          .withFields({ sessionId: this.sessionId, messageId: message.messageId })
          .warn('Unable to include the assistant answer in the message settlement');
      }
    }
    return settlement;
  }

  /**
   * One owner for the side effects of a terminal transition: durable rows,
   * terminal stream events, the `session_message_committed` diagnostic the
   * failure monitors read, the report obligation per message, and the drained
   * batch callback. Report and callback writes are best effort; a failure there
   * is logged and never fails the turn (plan B5).
   */
  private async applySettlement(
    reduction: MessageReduction,
    facts?: ControlPlaneReportFacts,
    source: ControlPlaneMessageSource = 'coordinator',
    assistantUnknownSubtype?: AssistantUnknownSubtype
  ): Promise<void> {
    const answerPrompt = reduction.changed.at(-1);
    if (answerPrompt === undefined) {
      await this.armAlarm();
      return;
    }
    const previousStates = new Map(
      this.messages.map(message => [message.messageId, message.state])
    );
    const { messages, changed } = withMessageSettlements(reduction, message =>
      this.settlementFor(message, facts, answerPrompt.messageId)
    );
    this.messages = messages;
    await this.persistMessages(changed);
    if (changed.some(message => previousStates.get(message.messageId) === 'accepted'))
      await this.settleRootStatus();
    for (const message of changed) {
      const lifecycleEventInserted = this.emitTerminal(message);
      this.recordReport(message, facts);
      logControlDiagnostic('session_message_committed', {
        sessionId: this.sessionId,
        source,
        messageId: message.messageId,
        fromState: previousStates.get(message.messageId),
        toState: message.state,
        terminalAt: message.settledAt,
        lifecycleEventInserted,
        cause: message.reason === null ? undefined : sanitizeDiagnosticToken(message.reason),
        runtimeHarness: message.container?.runtimeHarness,
      });
    }
    // Persist the callback, attempt delivery now, then arm only what remains:
    // a failed send keeps its due time and is retried by the alarm.
    this.persistBatchCallback(changed, facts);
    await this.repairOutboxes();
    await this.armAlarm();
    this.recordOrganizationUnavailableCause(changed, facts);
    this.recordAssistantUnknownSubtype(changed, facts, assistantUnknownSubtype);
  }

  /**
   * Attributes a settled `organization_unavailable` failure to the Cloud-side
   * state that keeps the organization out of the account profile. Diagnostic
   * only: it is scheduled with `waitUntil`, so settlement, readiness and the
   * outcome acknowledgment never wait on PostgreSQL. One batch produces one
   * observation and one profile read.
   */
  private recordOrganizationUnavailableCause(
    changed: readonly SessionMessage[],
    facts: ControlPlaneReportFacts | undefined
  ): void {
    if (facts?.assistantReason !== 'organization_unavailable') return;
    const affectedTurns = changed.filter(message => message.state === 'failed').length;
    if (affectedTurns === 0) return;
    this.ctx.waitUntil(
      (async () => {
        try {
          const metadata = await this.getMetadata();
          const userId = metadata?.identity.userId;
          const organizationId = metadata?.identity.orgId;
          await logOrganizationUnavailableCause({
            affectedTurns,
            ...(userId === undefined || organizationId === undefined
              ? {}
              : {
                  readFacts: () => this.organizationVisibilityFacts({ userId, organizationId }),
                }),
          });
        } catch {
          // Diagnostic only: a failed attribution never fails a settled turn.
        }
      })()
    );
  }

  /**
   * Names the native runtime event behind an `assistant_unknown` settlement so
   * the closed subtype split is countable. One record per settlement batch, no
   * identifiers, and only when the wrapper supplied the bounded subtype.
   */
  private recordAssistantUnknownSubtype(
    changed: readonly SessionMessage[],
    facts: ControlPlaneReportFacts | undefined,
    subtype: AssistantUnknownSubtype | undefined
  ): void {
    if (facts?.assistantReason !== 'unknown' || subtype === undefined) return;
    const failed = changed.filter(message => message.state === 'failed');
    if (failed.length === 0) return;
    // Hosted workspace sibling chats can queue their first prompt without
    // `metadata.initialMessage`; the persisted report anchor names the first
    // queued message then, so the initial/follow-up role stays correct.
    const initialMessageId =
      this.metadata?.initialMessage?.id ?? readReportAnchor(this.ctx.storage)?.initialMessageId;
    const initialTurns = failed.filter(message => message.messageId === initialMessageId).length;
    const role =
      initialTurns === failed.length ? 'initial' : initialTurns === 0 ? 'follow_up' : 'mixed';
    const identity = this.metadata?.identity;
    const origin =
      identity?.billingOrigin === 'code-review' || identity?.createdOnPlatform === 'code-review'
        ? 'code-review'
        : 'other';
    console.log(
      JSON.stringify(
        assistantUnknownSubtypeRecord({
          affectedTurns: failed.length,
          subtype,
          role,
          origin,
          providerOwnership:
            resolveAssistantProviderOwnership(
              facts.providerOwnership,
              facts.assistantReason,
              failed.at(-1)?.intent.agent.model
            ) ?? 'unknown',
        })
      )
    );
  }

  /**
   * Records the first-message report anchor once, from the kept report outbox
   * (spec §10 report contract). The anchor fields are all-or-none.
   */
  private ensureReportAnchor(first: SessionMessage | undefined): void {
    if (first === undefined || readReportAnchor(this.ctx.storage) !== undefined) return;
    const kiloSessionId = this.registration?.spec.kiloSessionId;
    if (kiloSessionId === undefined) return;
    writeReportAnchor(this.ctx.storage, {
      kiloSessionId,
      initialMessageId: first.messageId,
      createdAt: first.createdAt,
    });
  }

  private recordReport(message: SessionMessage, facts?: ControlPlaneReportFacts): void {
    try {
      const anchor = readReportAnchor(this.ctx.storage);
      const report = buildControlPlaneMessageReport({
        cloudAgentSessionId: this.sessionId,
        message,
        ...(anchor === undefined ? {} : { anchor: reportAnchorForQueue(anchor) }),
        ...(facts === undefined ? {} : { facts }),
        computeAccountLimitCode: computeAccountLimitCodeEnabled(this.env),
      });
      if (report !== undefined) this.reportOutbox.record(report);
    } catch {
      logger
        .withFields({ sessionId: this.sessionId, messageId: message.messageId })
        .warn('Cloud Agent report write failed; the turn is unaffected');
    }
  }

  private persistBatchCallback(
    changed: readonly SessionMessage[],
    facts?: ControlPlaneReportFacts
  ): void {
    try {
      const newlyTerminal = new Set(
        changed
          .filter(message => isTerminalMessage(message.state))
          .map(message => message.messageId)
      );
      this.messageCallbacks.persistDrainedBatchCallback(
        this.messages,
        newlyTerminal,
        undefined,
        facts
      );
    } catch {
      logger.withFields({ sessionId: this.sessionId }).warn('Cloud Agent callback write failed');
    }
  }

  private async repairOutboxes(now: number = Date.now()): Promise<void> {
    try {
      await this.reportOutbox.repair(now);
    } catch {
      // Best effort: a later settlement or alarm retries.
    }
    try {
      await this.messageCallbacks.repair(now);
    } catch {
      // Best effort: a later settlement or alarm retries.
    }
  }

  private persistQueuedEvent(message: SessionMessage): StoredEvent {
    return this.persistSynthetic(
      'cloud.message.queued',
      {
        messageId: message.messageId,
        content: renderQueuedMessageContent(message),
        delivery: 'queued',
      },
      `cloud-message/queued/${message.messageId}`,
      message.createdAt
    );
  }

  private emitSent(message: SessionMessage): void {
    this.emitSynthetic(
      'cloud.message.sent',
      {
        messageId: message.messageId,
        delivery: 'sent',
        ...(message.intent.turn.type === 'command' ? { turnType: 'command' } : {}),
      },
      `cloud-message/sent/${message.messageId}`,
      message.acceptedAt ?? message.createdAt
    );
  }

  /** Inserts the terminal event idempotently; returns whether a row was added. */
  private emitTerminal(message: SessionMessage): boolean {
    if (!isTerminalMessage(message.state)) return false;
    const accepted = message.acceptedAt !== null;
    const streamEventType =
      message.state === 'completed' ? 'cloud.message.completed' : 'cloud.message.failed';
    const payload =
      message.state === 'completed'
        ? { messageId: message.messageId, status: 'completed', delivery: 'sent', accepted: true }
        : message.state === 'cancelled'
          ? {
              messageId: message.messageId,
              status: 'interrupted',
              delivery: accepted ? 'sent' : 'queued',
              accepted,
              reason: 'interrupted',
              error: 'The message was interrupted',
            }
          : {
              messageId: message.messageId,
              status: 'failed',
              delivery: accepted ? 'sent' : 'queued',
              accepted,
              ...(message.billingFailure === undefined
                ? {}
                : { billingFailure: message.billingFailure }),
              ...(message.reason === null
                ? {}
                : {
                    reason: message.reason,
                    error:
                      specificWorkspaceSubtypeMessage(
                        message.settlement?.facts?.workspaceSubtype
                      ) ?? messageFailureText(message.reason),
                  }),
            };
    const timestamp = message.settledAt ?? Date.now();
    const id = this.eventQueries.insertUnique({
      executionId: '',
      sessionId: this.sessionId,
      streamEventType,
      payload: JSON.stringify(payload),
      timestamp,
      entityId: `terminal-message/${message.messageId}`,
    });
    if (id === null) return false;
    this.broadcast({
      id,
      execution_id: '',
      session_id: this.sessionId,
      stream_event_type: streamEventType,
      payload: JSON.stringify(payload),
      timestamp,
    });
    return true;
  }

  private emitCloudStatus(status: NonNullable<CloudStatusData['cloudStatus']>): void {
    this.emitSynthetic('cloud.status', { cloudStatus: status }, CLOUD_STATUS_ENTITY_ID);
  }

  /** Pushes the hosted storage state to the open chat so a raced metadata read still updates. */
  private emitHostedStorageLimit(hostedStorageLimit: boolean): void {
    const data: CloudHostedStatusData = { cloudSessionId: this.sessionId, hostedStorageLimit };
    this.emitSynthetic('cloud.hosted.status', data, CLOUD_HOSTED_STATUS_ENTITY_ID);
  }

  private emitSynthetic(
    streamEventType: StoredEvent['stream_event_type'],
    data: unknown,
    entityId: string,
    timestamp?: number
  ): void {
    this.broadcast(this.persistSynthetic(streamEventType, data, entityId, timestamp));
  }

  /** One row per entity keeps synthetic state replayable by cursor without unbounded growth. */
  private persistSynthetic(
    streamEventType: StoredEvent['stream_event_type'],
    data: unknown,
    entityId: string,
    timestamp: number = Date.now()
  ): StoredEvent {
    const payload = JSON.stringify(data);
    const id = this.eventQueries.upsert({
      executionId: '',
      sessionId: this.sessionId,
      streamEventType,
      payload,
      timestamp,
      entityId,
    });
    return {
      id,
      execution_id: '',
      session_id: this.sessionId,
      stream_event_type: streamEventType,
      payload,
      timestamp,
    };
  }

  private broadcast(event: StoredEvent, buffered = false): void {
    // A buffered text delta names the stored row but has not written it, so it is a live
    // update: the waiters coalesce it instead of flushing the buffer on every token.
    this.chatEventWaiters.wake(buffered ? 'delta' : event.id > 0 ? 'changed' : 'delta');
    this.dispatchStreamEvent(event);
  }

  private dispatchStreamEvent(event: StoredEvent): void {
    const stored =
      event.id > 0 && event.mutation_cursor === undefined
        ? this.eventQueries.findById(event.id)
        : null;
    this.ctx.waitUntil(
      this.streamHandler()
        .broadcastEvent(
          stored === null ? event : { ...event, mutation_cursor: stored.mutation_cursor }
        )
        .catch((error: unknown) => {
          logger
            .withFields({
              sessionId: this.sessionId,
              eventId: event.id,
              error: error instanceof Error ? error.name : 'UnknownError',
            })
            .error('Stream broadcast failed');
        })
    );
  }

  private deriveCloudStatus(): {
    type: 'preparing' | 'ready' | 'finalizing' | 'error';
    step?: string;
    message?: string;
  } | null {
    if (
      (this.route.state === 'unknown' ||
        this.route.state === 'preparing' ||
        this.route.state === 'failed') &&
      !this.messages.some(message => message.state === 'queued')
    ) {
      const failure = this.readRetainedTransportFailure();
      if (failure !== null) return failure;
    }
    switch (this.route.state) {
      case 'unknown':
        return null;
      case 'preparing': {
        const step = publicPreparationStep(this.route.step);
        return { type: 'preparing', ...(step === undefined ? {} : { step }) };
      }
      case 'ready':
      case 'reconnecting':
        return { type: 'ready' };
      case 'failed':
        if (
          this.route.reason === 'factory_authorization_unavailable' &&
          this.hasFactoryGrant() &&
          this.messages.some(message => message.state === 'queued')
        )
          return { type: 'preparing', step: 'workspace_setup' };
        return {
          type: 'error',
          message:
            specificWorkspaceSubtypeMessage(this.route.subtype) ??
            immediateFailureText(this.route.reason),
        };
    }
  }

  private readRetainedTransportFailure() {
    const payload = this.eventQueries.findByEntityId(CLOUD_STATUS_ENTITY_ID)?.payload;
    if (payload === undefined) return null;
    try {
      const status = sandboxUnreachableStatusSchema.safeParse(JSON.parse(payload));
      return status.success ? status.data.cloudStatus : null;
    } catch {
      return null;
    }
  }

  private async recordRootStatus(event: { type: string; properties: unknown }): Promise<void> {
    if (event.type !== 'session.status') return;
    const parsed = rootStatusEventSchema.safeParse(event.properties);
    if (!parsed.success || parsed.data.sessionID !== this.registration?.spec.kiloSessionId) return;
    this.rootStatus = { type: parsed.data.status.type, settled: false };
    await this.ctx.storage.put(ROOT_STATUS_KEY, this.rootStatus);
  }

  /** A Kilo v2 rename of the root: its title against the source stored before this event. */
  private nativeRootRename(event: {
    type: string;
    properties: Record<string, unknown>;
  }): string | undefined {
    const rootKiloSessionId = this.registration?.spec.kiloSessionId;
    if (
      rootKiloSessionId === undefined ||
      event.type !== 'conversation.source' ||
      event.properties.sessionID !== rootKiloSessionId
    )
      return undefined;
    // persistConversationEvent drops a source that names another session, so it is no rename.
    const title = nativeSessionTitle(event.properties.source, rootKiloSessionId);
    if (title === undefined) return undefined;
    const stored = this.eventQueries.findByEntityId(`conversation-source/${rootKiloSessionId}`);
    const previous =
      stored === null
        ? undefined
        : nativeSessionTitle(
            readNativeEventPayload(stored.payload)?.properties.source,
            rootKiloSessionId
          );
    return title === previous ? undefined : title;
  }

  private async settleRootStatus(): Promise<void> {
    if (this.rootStatus === undefined || this.rootStatus.settled) return;
    this.rootStatus = { ...this.rootStatus, settled: true };
    await this.ctx.storage.put(ROOT_STATUS_KEY, this.rootStatus);
  }

  /**
   * Kilo's stored root status can stay `busy` after a hang or kill ends the turn. A busy or
   * retry status that an accepted message's settlement followed, with no message accepted
   * since, is stale, so a reconnect starts idle. Otherwise Kilo's replayed status stays the
   * source, including native work that runs without a Cloud message.
   */
  private deriveSessionStatus(): SessionStatus | undefined {
    const root = this.rootStatus;
    const accepted = this.messages.some(message => message.state === 'accepted');
    if (root?.settled && (root.type === 'busy' || root.type === 'retry'))
      return { type: accepted ? 'busy' : 'idle' };
    const kiloSessionId = this.registration?.spec.kiloSessionId;
    const stored =
      kiloSessionId === undefined ? null : this.eventQueries.getLatestNativeStatus(kiloSessionId);
    const parsed = z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('busy') }),
        z.object({ type: z.literal('idle') }),
        z.object({
          type: z.literal('retry'),
          attempt: z.number(),
          message: z.string(),
          next: z.number(),
        }),
        z.object({
          type: z.literal('offline'),
          requestID: z.string(),
          message: z.string(),
        }),
      ])
      .safeParse(
        stored === null ? undefined : readNativeEventPayload(stored.payload)?.properties.status
      );
    if (accepted && (!parsed.success || parsed.data.type === 'idle')) return { type: 'busy' };
    return parsed.success ? parsed.data : undefined;
  }

  private deriveQueuedMessages(): QueuedMessageSnapshot[] {
    return this.messages
      .filter(
        message =>
          message.state === 'queued' ||
          message.state === 'accepted' ||
          message.state === 'failed' ||
          (message.intent.turn.type === 'command' && message.acceptedAt !== null)
      )
      .map(message => {
        const timestamp = message.acceptedAt ?? message.createdAt;
        const snapshot: QueuedMessageSnapshot = {
          messageId: message.messageId,
          content: renderQueuedMessageContent(message),
          timestamp,
          ...(message.intent.turn.type === 'command' ? { turnType: 'command' as const } : {}),
          ...(message.state === 'accepted' ? { delivery: 'sent' as const } : {}),
        };
        if (message.state === 'completed') {
          snapshot.completedAt = message.settledAt ?? timestamp;
        }
        if (message.state === 'failed' || message.state === 'cancelled') {
          snapshot.terminalFailure = {
            messageId: message.messageId,
            status: message.state === 'cancelled' ? 'interrupted' : 'failed',
            delivery: message.acceptedAt === null ? 'queued' : 'sent',
            accepted: message.acceptedAt !== null,
            ...(message.billingFailure === undefined
              ? {}
              : { billingFailure: message.billingFailure }),
            ...(message.reason === null
              ? { error: 'The message failed' }
              : {
                  reason: message.reason,
                  error:
                    specificWorkspaceSubtypeMessage(message.settlement?.facts?.workspaceSubtype) ??
                    messageFailureText(message.reason),
                }),
            timestamp: message.settledAt ?? timestamp,
          };
        }
        return snapshot;
      });
  }

  /**
   * The stream rows the first history page appends, trimmed to
   * `MAX_SNAPSHOT_ROWS_BYTES` newest first, and their measured size. The page's
   * own budget is reduced by that size so the response stays inside
   * `MAX_SESSION_PAGE_BYTES`. Queued turns are reserved first, so a failed run
   * always keeps the question row it is answering; preparation attempts give way.
   */
  private readSnapshotRows(): {
    preparationAttempts: PreparationAttempt[];
    queuedMessages: QueuedMessageSnapshot[];
    bytes: number;
  } {
    const encoder = new TextEncoder();
    const budget = { remaining: MAX_SNAPSHOT_ROWS_BYTES };
    // Both lists run oldest first, so walking back keeps the newest rows.
    const keepNewest = <T>(rows: T[]): T[] => {
      const kept: T[] = [];
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows.at(index);
        if (row === undefined) break;
        const rowBytes = encoder.encode(JSON.stringify(row)).byteLength;
        if (rowBytes > budget.remaining) break;
        budget.remaining -= rowBytes;
        kept.push(row);
      }
      return kept.reverse();
    };
    const queuedMessages = keepNewest(this.deriveQueuedMessages());
    const preparationAttempts = keepNewest(listPreparationAttempts(this.eventQueries));
    return {
      preparationAttempts,
      queuedMessages,
      bytes: MAX_SNAPSHOT_ROWS_BYTES - budget.remaining,
    };
  }

  private readPendingInteractions(): { questions: unknown[]; permissions: unknown[] } | undefined {
    return this.pendingInteractions === undefined
      ? undefined
      : {
          questions: this.pendingInteractions.questions,
          permissions: this.pendingInteractions.permissions,
        };
  }

  private async loadMessages(): Promise<SessionMessage[]> {
    const rows = await this.db
      .select()
      .from(controlPlaneMessages)
      .orderBy(asc(controlPlaneMessages.created_at), asc(controlPlaneMessages.message_id));
    return rows.map(rowToMessage);
  }

  /** The route view is the one persisted route state (attempt id included). */
  private async persistRoute(view: ControlPlaneRouteView): Promise<void> {
    const previousAttempt = this.currentAttemptId();
    if (
      previousAttempt !== null &&
      view.state !== 'unknown' &&
      view.attemptId !== previousAttempt
    ) {
      await this.settleMessages(
        this.messages
          .filter(message => message.state === 'accepted')
          .map(message => message.messageId),
        'failed',
        'agent_restarted'
      );
      // A replaced attempt retires its questions and permissions with its
      // runtime: a stale interaction id must not be answerable on the new one.
      await this.clearPendingInteractions();
    }
    const grant =
      view.state === 'unknown'
        ? await sandboxStateForAttempt(this.ctx.storage, null)
        : (await this.sandboxGrantSelected())
          ? await sandboxStateForAttempt(this.ctx.storage, view.attemptId)
          : null;
    // The route view and the grant attempt it mirrors are one atomic storage write.
    await this.ctx.storage.put({
      [ROUTE_KEY]: view,
      ...(grant === null ? {} : { [grant.key]: grant.value }),
    });
    this.route = view;
  }

  private async loadRoute(): Promise<ControlPlaneRouteView> {
    const parsed = controlPlaneRouteViewSchema.safeParse(await this.ctx.storage.get(ROUTE_KEY));
    return parsed.success ? parsed.data : { state: 'unknown' };
  }

  private async persistMessages(messages: readonly SessionMessage[]): Promise<void> {
    for (const message of messages) {
      const row = messageToRow(message);
      await this.db
        .insert(controlPlaneMessages)
        .values(row)
        .onConflictDoUpdate({ target: controlPlaneMessages.message_id, set: row });
    }
  }

  private sessionTimers() {
    return resolveControlPlaneTimers(this.env as unknown as Record<string, string | undefined>)
      .session;
  }

  /**
   * Runs one operation on the session's serialized chain. `queueWaitMs` is the
   * time this call spent behind earlier chain work; `taskMs` is the time it held
   * the chain, including alarm finalization. Startup and payload parsing happen
   * before this point and are not chain time.
   */
  private enqueue<T>(operation: string, task: () => Promise<T>): Promise<T> {
    const enqueuedAt = Date.now();
    const withStatus = async () => {
      const startedAt = Date.now();
      const queueWaitMs = Math.max(0, startedAt - enqueuedAt);
      try {
        return await task();
      } finally {
        try {
          await this.armAlarm();
        } catch {
          logger
            .withFields({ sessionId: this.sessionId })
            .warn('Session alarm finalization failed; the operation result is unchanged');
        }
        this.chainTiming.record(operation, queueWaitMs, Math.max(0, Date.now() - startedAt));
      }
    };
    const run = this.operations.tail.then(withStatus, withStatus);
    this.operations.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private emitChainTiming(report: SessionChainTimingReport): void {
    logger
      .withFields({
        sessionId: this.sessionId,
        logTag: 'session_chain_slow',
        ...report,
      })
      .warn(SESSION_CHAIN_SLOW_MESSAGE);
  }

  private emitChainTimingFailure(error: unknown): void {
    logger
      .withFields({
        sessionId: this.sessionId,
        logTag: 'session_chain_slow_emit_failed',
        error: errorMessage(error),
      })
      .warn(SESSION_CHAIN_EMIT_FAILED_MESSAGE);
  }
}
