export { NativeSyncClient, NativeSyncError } from './native-sync';
export type {
  NativeSyncOptions,
  NativeEvent,
  NativeSessionSummary,
  NativePresenceState,
  NativeSessionState,
  NativePresenceConnection,
  NativeSessionConnection,
  NativeInstanceReply,
  NativeSocket,
  NativeSocketConstructor,
} from './native-sync';
export {
  NATIVE_COMMANDS,
  isNativeCommand,
  nativeCommandOutcomeSchema,
  nativeCreateSessionResultSchema,
  commandResult,
  createdSession,
  transcriptText,
  sendNativePrompt,
} from './native-command';
export type {
  NativeCommand,
  NativeCommandOutcome,
  NativeCreateSessionResult,
  NativeCommandErrorMessages,
} from './native-command';
export { listNativeModels } from './native-sync-discovery';
export type { NativeDiscoveredModel } from './native-sync-discovery';
export { projectNativeSnapshot } from './native-sync-snapshot';
export type {
  NativeEntity,
  NativeAssetReader,
  NativeSnapshot,
  NativeSnapshotMessage,
  NativeSnapshotProjection,
  NativeSnapshotSession,
} from './native-sync-snapshot';
export {
  clearNativeConversationProjectionCache,
  readNativeConversation,
} from './native-conversation-source';
export type {
  NativeConversation,
  NativePendingRequests,
  NativePendingQuestion,
} from './native-conversation-source';

export {
  buildRestoreIncompleteReport,
  MAX_RECORDED_SKIPPED_DIFFS,
  parseRestoreIncompleteMessage,
  RESTORE_SKIP_REASON_WORDS,
  RESTORE_SKIP_REASONS,
} from './restore-outcome';
export type {
  ParsedRestoreIncompleteReport,
  ParsedRestoreSkipReason,
  RestoreDiffs,
  RestoreDiffSkip,
  RestoreIncompleteReport,
  RestoreSkipReason,
  RestoreSkipRecord,
} from './restore-outcome';

export { parseRuntimeContinuation, RUNTIME_CONTINUATION_PROMPTS } from './runtime-continuation';
export type { RuntimeContinuation, RuntimeContinuationReason } from './runtime-continuation';

export { isStreamError, isValidCloudAgentEvent } from './schemas';
export type { CloudAgentEvent, StreamError, StreamErrorCode } from './schemas';

export { formatError as formatSessionError } from './session-manager';
export { createSessionManager, RETAINED_MESSAGE_WINDOW } from './session-manager';
export type { SnapshotHistoryFailure } from './session-manager';
export { sessionConfigFromFetchedSession } from './session-config';
export {
  FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS,
  SPAWNED_NOT_FOUND_MAX_ATTEMPTS,
  fetchSessionWithNotFoundRetry,
  readFetchSessionErrorCode,
} from './session-fetch';
export { customerBillingFailureSchema, parseCustomerBillingFailure } from './schemas';
export type { CustomerBillingFailure } from './schemas';
export { CLI_MODEL_ID, cliModelLabel } from './cli-model';
export type {
  ActiveSessionType,
  CloudAgentModelOverride,
  CreateSessionManagerConfig,
  PaginatedSessionManagerConfig,
  SessionManager,
  SessionManagerConfig,
  SessionManagerAtoms,
  WorktreeChangesRefresh,
  WorkspaceArtifactsRefresh,
  SessionStatusIndicator,
  SessionConfig,
  StandalonePermission,
  StandaloneQuestion,
  StandaloneSuggestion,
  ChildSessionHydrationState,
  StoredMessage,
  DeliveredFailedPrompt,
  PendingSendConfirmation,
  PrepareInput,
} from './session-manager';

export type { FetchedSessionData, AssociatedPrData } from './types';

export { createCloudAgentSession, REMOTE_SESSION_EXIT_NOT_SUPPORTED } from './session';
export type {
  CloudAgentSession,
  CloudAgentSessionAcceptSuggestionInput,
  CloudAgentSessionAnswerInput,
  CloudAgentSessionConfig,
  CloudAgentSessionDismissSuggestionInput,
  CloudAgentSessionRejectInput,
  CloudAgentSessionRespondToPermissionInput,
  CloudAgentSessionSendInput,
  CloudAgentSessionTransport,
  PermissionResponse,
} from './session';

export type { SessionSnapshotFailure, SessionSnapshotFailureKind } from './snapshot-page';
export { cloudMessageInfoSchema, cloudMessagePartSchema } from './cloud-conversation-schemas';
export { normalize, normalizeCliEvent, isChatEvent, projectSessionGoal } from './normalizer';
export type { NormalizedEvent, ChatEvent, ChatEventVersion, ServiceEvent } from './normalizer';

export { createChatProcessor } from './chat-processor';
export type { ChatProcessor, ChatProcessorOptions } from './chat-processor';

export { TOOL_ACTIVITY_KEYS, classifyToolActivity } from './tool-activity';
export type { ToolActivityKey } from './tool-activity';

export { configureCloudAgentSdkRuntime } from './runtime';
export type { CloudAgentSdkRuntimeOverrides } from './runtime';

export { createServiceState } from './service-state';
export type { ServiceState, ServiceStateConfig } from './service-state';

export { createCloudAgentTransport, normalizeCloudAgentPayload } from './cloud-agent-transport';
export type { CloudAgentTransportConfig } from './cloud-agent-transport';

export { createBaseConnection, createBrowserLifecycleHooks } from './base-connection';
export type {
  BaseConnectionConfig,
  ConnectionLifecycleHooks,
  WebSocketHeaders,
} from './base-connection';

export { createCliHistoricalTransport } from './cli-historical-transport';
export type { CliHistoricalTransportConfig } from './cli-historical-transport';

export { createCliLiveTransport } from './cli-live-transport';
export type { CliLiveTransportConfig } from './cli-live-transport';

export {
  createUserWebConnection,
  CommandDeliveredError,
  UserWebCommandError,
} from './user-web-connection';
export type {
  UserWebConnection,
  UserWebConnectionConfig,
  UserWebSessionEventName,
  UserWebSessionEventData,
  SessionEventPayload,
  UserWebCliEvent,
  UserWebSystemEvent,
} from './user-web-connection';

export { createRemoteSessionOnConnection, parseCreateSessionResponse } from './create-session';

export {
  REMOTE_MODEL_IDENTITY_MAX_LENGTH,
  REMOTE_MODEL_MAX_MODELS_PER_PROVIDER,
  REMOTE_MODEL_MAX_MODELS_TOTAL,
  REMOTE_MODEL_MAX_PROVIDERS,
  REMOTE_MODEL_MAX_VARIANTS_PER_MODEL,
  REMOTE_MODEL_MAX_VARIANTS_TOTAL,
  createModelRefKeyMap,
  getRemoteModelRecommendedRank,
  isRemoteModelRecommended,
  modelRefSchema,
  modelRefsEqual,
  modelSelectionSchema,
  remoteModelCatalogV1Schema,
  remoteModelCatalogWireV1Schema,
  sortRemoteModelCatalogProviders,
} from './remote-model-catalog';
export type {
  ModelRef,
  ModelRefKeyMap,
  ModelSelection,
  RemoteModelCatalogV1,
  RemoteModelCatalogWireV1,
  RemoteModelOverride,
  RemoteModelState,
} from './remote-model-catalog';

export {
  buildSessionModelCatalogRows,
  classifySessionModelSource,
  createRemoteModelOverride,
  mapLegacyGatewayModelOptions,
  projectSessionModelSelection,
  resolveRemoteModelSelection,
  revalidateLegacyGatewayOverride,
  validateRemoteModelOverride,
} from './session-model-options';
export type {
  SessionModelCatalogRow,
  SessionModelOverrideOption,
  SessionModelSelectionOption,
  SessionModelSelectionProjection,
  SessionModelSource,
} from './session-model-options';

export type {
  CloudAgentApi,
  CloudAgentStreamTicket,
  CloudAgentStreamTicketResult,
  CreateRemoteSessionInput,
  RemoteAttachmentPart,
  TransportFactory,
  TransportSink,
  Transport,
  TransportSendPayload,
  SendPromptPayload,
  SendCommandPayload,
} from './transport';

export { createConnection } from './cloud-agent-connection';
export type { Connection, ConnectionConfig } from './cloud-agent-connection';

export { createMemoryStorage } from './storage/memory';
export { createJotaiStorage } from './storage/jotai';
export type { JotaiSessionStorage, JotaiStore } from './storage/jotai';
export type { SessionStorage, SessionSubscriptionKey } from './storage/types';

export {
  getStepFinishRoutedModel,
  getTaskToolSessionId,
  isSnapshotProgressPart,
  shouldEmitToolAttachment,
  stripPartContentIfFile,
} from './part-utils';
export type { RoutedModelRef } from './part-utils';
export { splitByContiguousPrefix } from './array-utils';

export { getSessionUsageSummary } from './session-usage';
export type {
  SessionUsageSummary,
  SessionUsageSummaryModel,
  SessionUsageSummaryTokens,
} from './session-usage';

export {
  selectOlderMessagesHeaderState,
  shouldAnnounceOlderMessagesArrival,
  shouldTriggerOlderMessagesLoad,
} from './older-messages';
export type { OlderMessagesHeaderState, OlderMessagesHeaderStateInputs } from './older-messages';

export { calculateContextUsagePercentage } from './context-usage';
export type { ContextUsage } from './context-usage';
export {
  buildContextLengthByModelId,
  buildContextLengthByProviderAndModel,
  resolveContextWindow,
} from './model-context-lengths';
export type { ContextLengthByProviderAndModel } from './model-context-lengths';

export {
  PREPARATION_CANCELLED_CODE,
  PREPARATION_CANCELLED_MESSAGE,
  isNoOpCompletedPreparationAttempt,
  isPreparationCancellation,
} from './preparation-attempts';
export {
  NON_FATAL_COMMAND_PHASE_KINDS,
  PREPARATION_STEP_KEYS,
  PREPARING_STEPS,
  isNonFatalCommandPhaseKey,
  nonFatalCommandPhaseKind,
} from './preparation-steps';
export type {
  NonFatalCommandPhaseKind,
  PreparationStepKey,
  PreparingStep,
} from './preparation-steps';

export type {
  KiloSdkMessageHistory,
  KiloSdkMessageHistoryPage,
  KiloSdkStoredMessage,
  MessageInfo,
  ProcessedMessage,
  SessionPhase,
  SessionActivity,
  AgentStatus,
  SdkStatusMessageCode,
  CloudStatus,
  QuestionState,
  PermissionState,
  UnreadableQuestionState,
  UnreadablePermissionState,
  SlashCommandInfo,
  SlashCommandCatalogStatus,
  SuggestionAction,
  SuggestionState,
  MessageDeliveryState,
  SessionCommit,
  PreparationAttempt,
  PreparationAttemptStatus,
  PreparationStepKind,
  PreparationStepSnapshot,
  PreparationStepStatus,
  ServiceStateSnapshot,
  SessionInfo,
  SessionGoal,
  SessionGoalStatus,
  KiloSessionId,
  CloudAgentSessionId,
  CloudSessionMetadata,
  CloudSessionSnapshotPage,
  ResolvedSession,
  SessionSnapshot,
  SessionSnapshotPage,
  CachedSessionSnapshotPage,
  SessionSnapshotPageOutcome,
  OlderMessagesError,
  Part,
  TextPart,
  ToolPart,
  FilePart,
  ReasoningPart,
  StepStartPart,
  StepFinishPart,
  CompactionPart,
  PatchPart,
  UserMessage,
  AssistantMessage,
  Message,
  Session,
  SessionStatus,
  QuestionInfo,
  SendMessagePayload,
} from './types';

// Canonical default-title contract from the ingest package, surfaced for app
// clients: a session created before auto-titling carries a
// `New session - <ISO>` placeholder that no display surface should show as
// the session's title.
export { isDefaultSessionTitle } from '@kilocode/session-ingest-contracts';

export { createConversationSourceReader } from './conversation-source';
export type { ConversationSource } from './conversation-source';
export type { CloudSessionMessagesWirePage } from './schemas';

export {
  buildStreamTicketRequestBody,
  CLOUD_AGENT_STREAM_TICKET_PATH,
  StreamTicketFetchError,
  StreamTicketHttpError,
  parseStreamTicketResponse,
  readStreamTicketRefusalMessage,
  requestCloudAgentStreamTicket,
  streamTicketRequestSchema,
  StreamTicketResponseSchema,
} from './stream-ticket';
export type {
  FetchStreamTicketOptions,
  StreamTicketParseResult,
  StreamTicketRequestOptions,
} from './stream-ticket';
