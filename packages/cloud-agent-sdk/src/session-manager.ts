import type { ToolDisplayMode } from './tool-detail-marker';
import type { AgentBoardState } from './agent-board';
import type { BackgroundActivityState } from './background-activity';
import type { CloudAgentAttachments } from '@kilocode/app-shared/cloud-agent';
import {
  readCloudAgentErrorFields,
  WORKSPACE_STOP_RETRY_MESSAGE,
  workspaceStopRetryMessage,
} from '@kilocode/app-shared/cloud-agent-error';
import { isControlPlaneSessionId, WORKSPACE_DELETING } from '@kilocode/session-ingest-contracts';
import { isSelectedModelUnavailableMessage } from '@kilocode/app-shared/code-review';
import type { CloudSessionSnapshotPage } from './types';
import {
  errorShapeSchema,
  cloudSessionMetadataSchema,
  cloudSessionMessagesPageSchema,
  parseCustomerBillingFailure,
  type CustomerBillingFailure,
  type SessionStatus,
} from './schemas';
import type {
  CreateRemoteSessionInput,
  RemoteAttachmentPart,
  SendCommandPayload,
  SendPromptPayload,
  TransportSendPayload,
} from './transport';
import { modelRefsEqual } from './remote-model-catalog';
import type {
  ModelRef,
  ModelSelection,
  RemoteModelOverride,
  RemoteModelState,
} from './remote-model-catalog';
import type { RemoteCommandState } from './remote-command-catalog';
import type { ChatEventVersion, NormalizedEvent } from './normalizer';
import { atom } from 'jotai';
import type { Atom, WritableAtom } from 'jotai';
import {
  createCloudAgentSession,
  REMOTE_SESSION_CREATION_NOT_SUPPORTED,
  REMOTE_SESSION_CREATION_SCOPE_UNRESOLVED,
  REMOTE_SESSION_ORGANIZATION_MISMATCH,
} from './session';
import { REMOTE_SESSION_EXIT_NOT_SUPPORTED } from './remote-session-exit-messages';
import type { CloudAgentSession, CloudAgentSessionConfig } from './session';
import { createChatProcessor, createSyntheticUserMessage } from './chat-processor';
import { removePendingRequest, upsertByRequestId } from './pending-requests';
import { statusMessageFor } from './status-copy';
import {
  isSessionSnapshotFailure,
  replayStoredMessages,
  sessionSnapshotFailureMessage,
} from './snapshot-page';
import type { SessionSnapshotFailure, SessionSnapshotFailureKind } from './snapshot-page';
import { createJotaiStorage } from './storage/jotai';
import type { JotaiSessionStorage, JotaiStore } from './storage/jotai';
import type { SessionStorage } from './storage/types';
import { orderMessageIds } from './storage/helpers';
import type { CloudAgentApi, CloudAgentStreamTicketResult } from './transport';
import type { ConnectionLifecycleHooks, WebSocketHeaders } from './base-connection';
import type {
  CloudAgentSessionId,
  CloudSessionMetadata,
  KiloSessionId,
  ResolvedSession,
  SessionSnapshot,
  SessionSnapshotPage,
  CachedSessionSnapshotPage,
  SessionSnapshotPageOutcome,
  SessionInfo,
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
  SuggestionState,
  MessageDeliveryState,
  MessageInfo,
  Part,
  FilePart,
  OlderMessagesError,
  PreparationAttempt,
  SessionCommit,
  SessionConfig,
  FetchedSessionData,
  AssociatedPrData,
} from './types';
import type { QuestionInfo } from '@kilocode/app-shared/opencode';
import { splitByContiguousPrefixIncremental, type ContiguousPrefixSplit } from './array-utils';
import { addBoundedKeeping, setBoundedKeeping } from './bounded-map';
import { createRevisionedSetProjection } from './revisioned-set-projection';
import { sessionConfigFromFetchedSession } from './session-config';
import { createTranscriptRowRestore } from './transcript-row-restore';
import { readCachedPage } from './cached-page-read';
import { indicatorForCloudStatus, indicatorForStatus } from './status-indicator';
import type { SessionStatusIndicator } from './status-indicator';
import type { UserWebConnection } from './user-web-connection';
import { generateMessageId } from './message-id';
import { findLatestContextUsage } from './context-usage';
import type { ContextUsage } from './context-usage';
import { CLI_MODEL_ID, cliModelLabel } from './cli-model';
import { readCloudSnapshotPage, type SnapshotRead } from './cloud-agent-transport';

/**
 * The machine kind of a failed session-history read, carried beside
 * `errorAtom` so consumers classify retry versus terminal without decoding
 * the English error message.
 */
export type SnapshotHistoryFailure = {
  kind: 'retryable_failure' | 'too_large' | 'invalid_data';
};

type StoredMessage = { info: MessageInfo; parts: Part[] };
type SessionManagerPromptPayload = Omit<SendPromptPayload, 'model'> & { model?: string };
type SessionManagerCommandPayload = Omit<SendCommandPayload, 'model'> & { model?: string };
type SessionManagerSendPayload = SessionManagerPromptPayload | SessionManagerCommandPayload;
/** In-session cloud-agent model pick. Separate from remoteModelOverride — no remote clear rules. */
type CloudAgentModelOverride = {
  model: string;
  variant?: string;
};

/**
 * The refresh signal of one session-scoped channel (worktree changes, workspace
 * artifacts). `revision` is the newest revision the server announced and is
 * absent before any; `connectionVersion` counts the connections a channel has
 * accepted for the session, so a consumer sees a reconnect as a change even
 * when no revision moved.
 */
type SessionChannelRefresh = {
  cloudSessionId: string;
  revision?: number;
  connectionVersion: number;
};
type WorktreeChangesRefresh = SessionChannelRefresh;
type WorkspaceArtifactsRefresh = SessionChannelRefresh;

/**
 * The channel's signal after a new connection: the connection counter moves so
 * a consumer refetches, and the announcement revision is kept, because a
 * reconnect replays the channel's current state rather than superseding it.
 */
function withConnectionBump(
  signal: SessionChannelRefresh | null,
  cloudSessionId: string
): SessionChannelRefresh {
  return {
    ...signal,
    cloudSessionId,
    connectionVersion: (signal?.connectionVersion ?? 0) + 1,
  };
}

/**
 * The channel's signal for an announced revision, carrying the connection
 * counter forward so a reconnect and a revision change stay distinguishable.
 */
function withRevision(
  signal: SessionChannelRefresh | null,
  cloudSessionId: string,
  revision: number
): SessionChannelRefresh {
  return {
    cloudSessionId,
    revision,
    connectionVersion: signal?.connectionVersion ?? 0,
  };
}

type ActiveSessionType = ResolvedSession['type'];
type ObservedModelSource = 'session' | 'message' | 'catalog';
/**
 * A pending question together with the options it offers. `question.asked` may
 * arrive without options; the manager only raises this state when they are
 * present, so the narrowing is guaranteed at the atom.
 */
type StandaloneQuestion = QuestionState & { questions: QuestionInfo[] };
type StandalonePermission = PermissionState;
type StandaloneSuggestion = SuggestionState;
type ChildSessionHydrationState =
  | { status: 'idle' }
  | { status: 'loading' }
  | {
      status: 'ready';
      /**
       * Opaque cursor for the child's next older page, or null when fully read
       * or when the next older page failed terminally.
       */
      cursor: string | null;
      /** True when the child has more older history to load. */
      hasOlder: boolean;
      /** True while `loadOlderChildMessages` is fetching a page for this child. */
      isLoadingOlder: boolean;
      /** Typed failure from the child's most recent older-messages load. */
      olderError: OlderMessagesError | null;
      /** Total items omitted across every page loaded for this child so far. */
      omittedItemCount: number;
    }
  | {
      status: 'error';
      /**
       * Machine kind of the failed history read, or null when the failure
       * carried none (a thrown read or a worker 404). The kind decides whether
       * a surface offers a Retry.
       */
      kind: SessionSnapshotFailureKind | null;
      message: string;
    };

const IDLE_CHILD_SESSION_HYDRATION_STATE = {
  status: 'idle',
} satisfies ChildSessionHydrationState;

const EMPTY_REMOTE_MODEL_STATE = {
  ownerConnectionId: null,
  protocol: 'unknown',
  refresh: 'idle',
} satisfies RemoteModelState;

const EMPTY_REMOTE_COMMAND_STATE = {
  ownerConnectionId: null,
  refresh: 'idle',
  commands: [],
} satisfies RemoteCommandState;

/** UUID v1–v5 shape used to gate orgId inheritance on create_session. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const TRANSCRIPT_CLEARED_INDICATOR = 'View cleared — earlier messages are still on this session';

/**
 * Maximum number of sessions with an in-memory record of retried delivery
 * failures. Mirrors the durable store's per-user session cap: without one, a
 * long-lived manager would keep a set for every session the user ever retried.
 */
const RESOLVED_DELIVERY_MEMORY_MAX_SESSIONS = 20;

/**
 * Maximum number of sessions with an in-memory record of a prompt a failed send
 * could not deliver. Bounded like the delivery-failure record: a long-lived
 * manager would otherwise keep a prompt string for every session that ever
 * failed a send.
 */
const FAILED_PROMPT_MEMORY_MAX_SESSIONS = 20;

/**
 * Maximum number of session ids the manager tracks as not available. An entry
 * is dropped when a `fetchSession` for the id succeeds, so the cap bounds how
 * many ids one manager tracks.
 */
const DENIED_SESSION_MEMORY_MAX_SESSIONS = 20;

/**
 * Maximum number of sessions whose failed sends wait for a confirmation. A
 * long-lived manager serves many sessions, so this record is bounded like the
 * sibling maps; the active session is never evicted.
 */
const PENDING_CONFIRMATION_MAX_SESSIONS = 20;

/**
 * Maximum number of retained messages. Once the loaded transcript exceeds this,
 * `trimRetainedHistory` drops the oldest loaded older-page from local storage.
 */
export const RETAINED_MESSAGE_WINDOW = 200;

/** Run `fn` inside the storage's batch when it provides one. */
function runStorageBatch<T>(storage: SessionStorage, fn: () => T): T {
  return storage.batch ? storage.batch(fn) : fn();
}

/**
 * How long a matching `Aborted` error stays suppressed after an interrupt RPC
 * settles. The service can deliver the abort before the HTTP acknowledgement or
 * later, for example replayed after a reconnect (the transport backs off up to
 * 30s per attempt). Past this window the error belongs to something else and
 * must reach `errorAtom` again.
 */
export const INTERRUPT_ABORT_SUPPRESSION_MS = 30_000;

/**
 * Shared empty-parts sentinel. `memoizedStoredMessage` compares `cached.parts
 * === parts`; `partsMap.get(id) ?? []` would allocate a fresh array on every
 * `partsRevision` bump, defeating the memo for rows that have no parts entry.
 */
const EMPTY_PARTS: Part[] = [];

/**
 * Shared empty sentinel for child-session transcripts, so a session with no
 * child rows does not allocate a fresh array on every getter call.
 */
const EMPTY_CHILD_MESSAGES: StoredMessage[] = [];

/**
 * Shared empty sentinel for the read-only resolved-delivery projection, so a
 * session with no recorded resolution does not allocate a Set per derivation.
 */
const EMPTY_RESOLVED_DELIVERY_FAILURES: ReadonlySet<string> = new Set();

/**
 * Shared empty sentinel for the read-only in-flight-supersede projection, for
 * the same reason as `EMPTY_RESOLVED_DELIVERY_FAILURES`.
 */
const EMPTY_SUPERSEDED_IN_FLIGHT: ReadonlySet<string> = new Set();

/**
 * Flatten a `ModelSelection` into the Decision 5 create_session model object.
 * `variant` is nested only when present (no second top-level field).
 */
function flattenModelSelectionForCreate(selection: ModelSelection): {
  providerID: string;
  modelID: string;
  variant?: string;
} {
  return {
    providerID: selection.model.providerID,
    modelID: selection.model.modelID,
    ...(selection.variant ? { variant: selection.variant } : {}),
  };
}

/**
 * Compute optional inheritance fields for `/new` create_session from the
 * active session's manager state (Decision 6).
 */
function computeCreateRemoteSessionInheritance(args: {
  modelSelection: ModelSelection | null | undefined;
  sessionMode: string | null | undefined;
  lastPromptMode: string | null;
  organizationId: string | null | undefined;
}): CreateRemoteSessionInput {
  const input: CreateRemoteSessionInput = {};
  if (args.modelSelection) {
    input.model = flattenModelSelectionForCreate(args.modelSelection);
  }
  const mode = args.sessionMode && args.sessionMode !== '' ? args.sessionMode : args.lastPromptMode;
  if (mode) {
    input.agent = mode;
  }
  if (args.organizationId && UUID_RE.test(args.organizationId)) {
    input.orgId = args.organizationId;
  }
  return input;
}

/**
 * The session id a chat event belongs to, or null for a service event. A live
 * chat event for a child session is proof the child is producing output, which
 * is what makes a stored "could not load" hydration failure stale.
 */
function chatEventSessionId(event: NormalizedEvent): string | null {
  switch (event.type) {
    case 'message.updated':
      return event.info.sessionID;
    case 'message.part.updated':
      return event.part.sessionID;
    case 'message.part.delta':
    case 'message.part.removed':
    case 'message.removed':
      return event.sessionId;
    default:
      return null;
  }
}

type PrepareInput = {
  prompt: string;
  mode: string;
  model: string;
  variant?: string;
  githubRepo?: string;
  gitlabProject?: string;
  envVars?: Record<string, string>;
  setupCommands?: string[];
  upstreamBranch?: string;
  autoCommit?: boolean;
  profileId?: string;
  /** Optional structured payload for the first execution (command variant allows slash-command starts). */
  initialPayload?: TransportSendPayload;
  initialMessageId?: string;
};

type SessionManagerConfig = {
  store: JotaiStore;
  resolveSession: (kiloSessionId: KiloSessionId) => Promise<ResolvedSession>;
  getTicket: (
    sessionId: CloudAgentSessionId
  ) => CloudAgentStreamTicketResult | Promise<CloudAgentStreamTicketResult>;
  fetchSnapshot: (
    kiloSessionId: KiloSessionId,
    options?: { signal?: AbortSignal }
  ) => Promise<SessionSnapshot>;
  /**
   * Page-aware root snapshot fetch. Called by transports for the initial
   * bounded load and by the manager for `loadOlderMessages`. Optional so the
   * legacy `fetchSnapshot`-only path keeps working for callers that haven't
   * migrated to the paginated endpoint yet (e.g. server-side, tests). The
   * mobile adapter is the canonical provider.
   *
   * `null` represents an access-not-found outcome (worker returns 404).
   */
  fetchSnapshotPage?: (
    kiloSessionId: KiloSessionId,
    options: { cursor?: string; signal?: AbortSignal }
  ) => Promise<SessionSnapshotPageOutcome | null>;
  fetchCloudSession?: (sessionId: CloudAgentSessionId) => Promise<CloudSessionMetadata>;
  fetchCloudSnapshotPage?: (
    sessionId: CloudAgentSessionId,
    options: { cursor?: string; limit?: number; kiloSessionId?: string }
  ) => Promise<unknown>;
  /**
   * Optional caller-persisted transcript page, used to paint a cached session
   * on open before the live transport's snapshot refresh settles. `switchSession`
   * replays the cache independently of the session-metadata round trip. It
   * never delays `connect()` or overwrites a live replay, and applies only
   * while the switch generation and session identity still match.
   * A missing hook or a `null` result is a no-op: the loading skeleton stays
   * up until the transport replays the transcript. A reader that answers
   * synchronously has its page applied within `switchSession` itself, so the
   * reopened session is on screen before the caller's next paint.
   */
  readCachedSnapshotPage?: (
    kiloSessionId: KiloSessionId
  ) => CachedSessionSnapshotPage | null | Promise<CachedSessionSnapshotPage | null>;
  /**
   * Optional subscription to cache updates. The manager listens for a page
   * that becomes available after an open began (for example streamed server
   * hydration) and re-reads `readCachedSnapshotPage` while that open still
   * accepts a cached page. Returns an unsubscribe callback.
   */
  subscribeCachedSnapshotPage?: (listener: (kiloSessionId: KiloSessionId) => void) => () => void;
  writeCachedSnapshotPage?: (page: CachedSessionSnapshotPage) => void;
  /**
   * Optional request to remove the caller-persisted page for a session.
   * `switchSession` calls it when an open is answered as not available. The
   * consumer deletes the page for the id and must not re-queue a write it
   * already holds for it. The call never delays or replaces the open's
   * terminal error: a returned promise is not awaited and its rejection is
   * dropped, like a cache write.
   */
  invalidateCachedSnapshotPage?: (kiloSessionId: KiloSessionId) => void | Promise<void>;
  /**
   * Optional classifier for a `fetchSession` failure that means "the request
   * never answered" — a client-side deadline abort — as opposed to the server
   * responding with a failure. On such a stall with nothing cached to paint,
   * `switchSession` keeps the open pending so the slow-load state surfaces
   * the taking-longer message + Retry at its own threshold, instead of a
   * premature terminal error screen winning the race against the threshold.
   * Callers without a client deadline (web) pass nothing, so their behavior
   * is unchanged.
   */
  isStalledTransportError?: (err: unknown) => boolean;
  /**
   * Opt-in for a consumer that opens a session immediately after creating it
   * (the extension's CLI target). A just-created session can answer NOT_FOUND
   * until its row is readable, so inside the window the open keeps loading and
   * retries instead of latching the terminal not-available state. Absent, a
   * NOT_FOUND stays terminal, which is what web and mobile expect.
   */
  spawnedSessionOpen?: SpawnedSessionOpenOptions;
  /**
   * The consumer's send path can deliver remote-CLI attachment parts: it
   * materializes the presigned GET parts and passes them as `attachmentParts`.
   * The `supportsAttachments` gate reports a `remote` session supported only
   * when this is set, and the send guard refuses `attachmentParts` from a
   * consumer that did not declare it — a consumer that knows only the
   * cloud-only `attachments` field (web) would otherwise render an attachment
   * control whose send the session manager rejects with `Only Cloud Agent
   * sessions support attachments`. The mobile adapter is the canonical
   * provider; web passes nothing, so its remote sessions stay unsupported.
   */
  supportsRemoteAttachmentParts?: boolean;
  websocketBaseUrl?: string;
  userWebConnection: UserWebConnection;
  api: CloudAgentApi;
  lifecycleHooks?: ConnectionLifecycleHooks;
  websocketHeaders?: WebSocketHeaders;
  /** Requests bounded completed-tool previews in historical stream replay. */
  toolDisplay?: ToolDisplayMode;
  prepare: (
    input: PrepareInput
  ) => Promise<{ cloudAgentSessionId: CloudAgentSessionId; kiloSessionId: KiloSessionId }>;
  initiate: (input: { cloudAgentSessionId: CloudAgentSessionId }) => Promise<unknown>;
  fetchSession: (kiloSessionId: KiloSessionId) => Promise<FetchedSessionData>;
  onKiloSessionCreated?: (kiloSessionId: KiloSessionId) => void;
  onComplete?: () => void;
  onBranchChanged?: (branch: string) => void;
  onSendFailed?: (messageText: string, displayMessage?: string, error?: unknown) => void;
  /**
   * Optional durable memory of message ids the user resolved by retrying,
   * scoped to one session. Read on `switchSession` and consulted when a
   * `cloud.message.failed` event arrives: the DO replays its stored events on
   * the next open, so without this the cleared footer returns after a relaunch.
   * It also carries every row an accepted retry replaced — a delivered user row
   * and the failed response row it re-sent — so the transcript keeps hiding
   * them after a relaunch. Callers without a reader (web, tests) keep the
   * in-memory-only behaviour.
   */
  readResolvedDeliveryFailures?: (kiloSessionId: KiloSessionId) => Promise<readonly string[]>;
  /**
   * Optional sink for a message id the user resolved by retrying, so the next
   * open can drop its replayed `cloud.message.failed` and keep a replaced row
   * hidden. Never throws into the caller; a failed write costs one restored
   * footer, not a broken retry.
   */
  persistResolvedDeliveryFailure?: (kiloSessionId: KiloSessionId, messageId: string) => void;
  /**
   * Optional durable memory of failed sends whose outcome is unknown, scoped to
   * one session: the transport reported an error but the server may have
   * accepted the message, so the confirmed row can still arrive — on a live
   * update, or with a later open's page. Read on `switchSession`, because the
   * route that sent the message may be gone by the time the confirmation
   * arrives, and the draft the caller restored survives that teardown. Callers
   * without a reader keep the in-memory-only behaviour, which covers a
   * confirmation that arrives while the same manager is open.
   */
  readPendingSendConfirmations?: (
    kiloSessionId: KiloSessionId
  ) => Promise<readonly PendingSendConfirmation[]>;
  /** Optional sink for a failed send whose outcome is unknown. */
  persistPendingSendConfirmation?: (
    kiloSessionId: KiloSessionId,
    messageId: string,
    text: string
  ) => void;
  /** Optional sink retiring that record once the confirmation arrived. */
  clearPendingSendConfirmation?: (kiloSessionId: KiloSessionId, messageId: string) => void;
  /**
   * Optional sink for tool attachment bytes, called just before the chat
   * processor strips a completed tool part's attachment data URLs for storage.
   *
   * - Images (any tool): emitted unchanged.
   * - Non-images: emitted only when `part.tool === 'send_file'`.
   *
   * Receives the raw data URL exactly once per processor pass; consumers use
   * it to persist bytes outside the in-memory store (e.g. mobile's
   * file-system cache). Web never passes it, so web behaviour is unchanged.
   */
  onToolAttachment?: (
    partId: string,
    attachment: { mime: string; filename?: string; dataUrl: string }
  ) => void;
  /**
   * Optional sink for top-level file part URLs, called just before the chat
   * processor strips a file part's `url` and `source.text` for storage.
   * Receives the raw URL exactly once per processor pass; consumers use it to
   * preview the file later (e.g. mobile). Web never passes it.
   */
  onFilePart?: (partId: string, file: { mime: string; filename?: string; url: string }) => void;
  onRemoteSessionOpened?: (data: { kiloSessionId: KiloSessionId }) => void;
  onRemoteSessionMessageSent?: (data: { kiloSessionId: KiloSessionId }) => void;
};

/**
 * Config for callers that supply `fetchSnapshotPage` and omit the legacy
 * unpaginated `fetchSnapshot` callback. Kept separate from
 * `SessionManagerConfig` so existing callers indexing
 * `SessionManagerConfig['fetchSnapshot']` remain backward-compatible.
 */
type PaginatedSessionManagerConfig = Omit<
  SessionManagerConfig,
  'fetchSnapshot' | 'fetchSnapshotPage'
> & {
  fetchSnapshot?: SessionManagerConfig['fetchSnapshot'] | undefined;
  fetchSnapshotPage: NonNullable<SessionManagerConfig['fetchSnapshotPage']>;
};

type CreateSessionManagerConfig = SessionManagerConfig | PaginatedSessionManagerConfig;

type W<T> = WritableAtom<T, [T], void>;

/**
 * A failed send the server accepted: see `SessionManagerAtoms.deliveredFailedPrompt`.
 */
type DeliveredFailedPrompt = {
  messageId: string;
  text: string;
  sequence: number;
};

/**
 * A send whose outcome the transport could not confirm: see
 * `SessionManagerConfig.readPendingSendConfirmations`.
 */
type PendingSendConfirmation = { messageId: string; text: string };

type SessionManagerAtoms = {
  isStreaming: W<boolean>;
  isLoading: W<boolean>;
  /**
   * True while cached transcript rows are on screen and the session's current
   * transcript has not landed yet. False for callers without a cached-page
   * reader.
   */
  isRefreshingCachedTranscript: W<boolean>;
  /** Route identity owning an authorized cached/early page before metadata lands. */
  cachedTranscriptSessionId: Atom<string | null>;
  /**
   * True from a session switch (and each reconnect) until the live transport
   * finishes replaying history. Service-state transcript rows, such as
   * preparation attempts, arrive during that replay. Transports that never
   * signal replay completion leave it true.
   */
  isReplayingLiveHistory: W<boolean>;
  /** Session structurally cannot accept input (no transport send). */
  isReadOnly: W<boolean>;
  /**
   * The active resolved transport can deliver attachments for this session
   * through a path its consumer supports: the cloud-only `attachments` field
   * for `cloud-agent`, or remote-CLI `attachmentParts` for a `remote` session
   * when the consumer declared `supportsRemoteAttachmentParts`.
   */
  supportsAttachments: W<boolean>;
  activeSessionType: W<ActiveSessionType | null>;
  remoteModelState: W<RemoteModelState>;
  remoteCommandState: W<RemoteCommandState>;
  observedModel: W<ModelSelection | null>;
  remoteModelOverride: W<RemoteModelOverride | null>;
  /** Session-scoped cloud-agent model pick; cleared on switchSession. Not remote. */
  cloudAgentModelOverride: W<CloudAgentModelOverride | null>;
  canSend: W<boolean>;
  canInterrupt: W<boolean>;
  statusIndicator: W<SessionStatusIndicator | null>;
  error: W<string | null>;
  question: W<QuestionState | null>;
  activeQuestion: W<StandaloneQuestion | null>;
  activePermission: W<StandalonePermission | null>;
  /** Every pending question, oldest first. `activeQuestion` is the head. */
  pendingQuestions: W<readonly StandaloneQuestion[]>;
  backgroundActivity: W<BackgroundActivityState>;
  agentBoard: W<AgentBoardState>;
  /** Every pending permission, oldest first. `activePermission` is the head. */
  pendingPermissions: W<readonly StandalonePermission[]>;
  /**
   * Pending question requests whose list this app could not read, oldest first.
   * No card can answer them; the surfaces show a notice that points the user at
   * the CLI.
   */
  unreadableQuestions: W<readonly UnreadableQuestionState[]>;
  /**
   * Pending permission requests whose scope this app could not read, oldest
   * first. No card can answer them; the surfaces show a notice that points the
   * user at the CLI.
   */
  unreadablePermissions: W<readonly UnreadablePermissionState[]>;
  activeSuggestion: W<StandaloneSuggestion | null>;
  sessionInfo: W<SessionInfo | null>;
  sessionId: W<CloudAgentSessionId | null>;
  activity: W<SessionActivity>;
  agentStatus: W<AgentStatus>;
  cloudStatus: W<CloudStatus | null>;
  setupLog: W<readonly string[]>;
  preparationAttempts: W<readonly PreparationAttempt[]>;
  commits: W<readonly SessionCommit[]>;
  sessionConfig: W<SessionConfig | null>;
  sessionType: W<ActiveSessionType | null>;
  chatUI: W<{ shouldAutoScroll: boolean }>;
  permission: W<PermissionState | null>;
  suggestion: W<SuggestionState | null>;
  pendingMessages: W<ReadonlyMap<string, MessageDeliveryState>>;
  /**
   * Optimistic user-message ids whose transport send has not settled, for the
   * active session. Drives the request-pending "Sending" cue. It is empty on a
   * fresh load and never outlives the request, so a restored or queued synthetic
   * row cannot be shown as still sending.
   */
  sendingMessageIds: W<ReadonlySet<string>>;
  failedPrompt: W<string | null>;
  billingFailure: W<CustomerBillingFailure | null>;
  /**
   * The failed send the server accepted after all, for the active session: the
   * response was lost, so the caller had already put the text back, and the
   * confirmed row then arrived under the saved message id. A client withdraws
   * the text it restored — its restored attachments too — so the message stays
   * in the transcript alone. `sequence` increments per event, so a client effect
   * that clears once runs once even when the same text is delivered twice.
   */
  deliveredFailedPrompt: W<DeliveredFailedPrompt | null>;
  fetchedSessionData: W<FetchedSessionData | null>;
  /** Slash command catalog reported by the wrapper for the current session. */
  availableCommands: W<SlashCommandInfo[]>;
  /**
   * Bound status of that catalog, or `null` when the wrapper sent the whole
   * catalog. Present when rows were dropped or the kept rows exceed a bound.
   */
  availableCommandsCatalogStatus: W<SlashCommandCatalogStatus | null>;
  worktreeChangesRefresh: W<WorktreeChangesRefresh | null>;
  workspaceArtifactsRefresh: W<WorkspaceArtifactsRefresh | null>;
  messagesList: Atom<StoredMessage[]>;
  staticMessages: Atom<StoredMessage[]>;
  dynamicMessages: Atom<StoredMessage[]>;
  totalCost: Atom<number>;
  contextUsage: Atom<ContextUsage | undefined>;
  childMessages: Atom<(childSessionId: string) => StoredMessage[]>;
  childSessionStatus: Atom<(childSessionId: string) => SessionStatus | undefined>;
  childSessionHydrationState: Atom<(childSessionId: string) => ChildSessionHydrationState>;
  childSessionError: Atom<(childSessionId: string) => string | null>;
  /** Machine kind of the latest session-history failure, cleared with `error`. */
  failedHistoryKind: W<SnapshotHistoryFailure | null>;
  /** True when the latest page left a non-null cursor (more history to load). */
  hasOlderMessages: W<boolean>;
  /** True while `loadOlderMessages()` is fetching a page. */
  isLoadingOlderMessages: W<boolean>;
  /** Typed failure from the most recent older-messages load. */
  olderMessagesError: W<OlderMessagesError | null>;
  /** Total items omitted across every page loaded so far (initial + older). */
  olderMessagesOmittedItemCount: W<number>;
  /**
   * True after `/clear` this visit until the first successful post-clear
   * `send()`, switch, or destroy. While set: older-page loads are blocked,
   * and reconnect replay purges everything except ids already in local
   * storage when the replay started (live post-clear turns). First successful
   * send clears the marker so a later reconnect shows full server history
   * (pre-clear messages may reappear — accepted tradeoff).
   */
  transcriptCleared: W<boolean>;
  /**
   * Ids the user resolved by retrying, for the active session: a failed
   * delivery entry, or every row an accepted retry replaced (the delivered
   * user row and the failed response row it re-sent). Seeded from the durable
   * resolved record on open, so a replaced row stays hidden across a
   * switch-back and a relaunch.
   */
  resolvedDeliveryFailures: Atom<ReadonlySet<string>>;
  /**
   * Ids whose failed row a re-send superseded while it is still in flight, for
   * the active session. The row must stop rendering in the same tap as the
   * retry, before the manager can record the accepted resolution, so the caller
   * marks it with `markMessageSuperseded`. The record is keyed by the session
   * that owns the row, so switching away and back keeps the row hidden.
   */
  supersededInFlightMessageIds: Atom<ReadonlySet<string>>;
};

type SessionManager = {
  switchSession(kiloSessionId: KiloSessionId): Promise<void>;
  /**
   * Record that the consumer just created this session, so an open that races
   * its row can wait for it instead of latching "no longer available". Only
   * meaningful with `spawnedSessionOpen` configured.
   */
  noteSpawnedSession(kiloSessionId: KiloSessionId): void;
  hydrateChildSession(childSessionId: KiloSessionId): Promise<void>;
  /**
   * Load the next page of older messages for a hydrated child session using
   * that child's own cursor. Replays through the child apply path, updates
   * only per-child pagination state, and never touches the root session's
   * cursor or atoms. No-op when `fetchSnapshotPage` is absent, the child is
   * not ready, or the child has no cursor. A terminal older-page failure
   * clears the child's cursor, so later calls are no-ops until the next
   * `switchSession` resets the per-child hydration state.
   */
  loadOlderChildMessages(childSessionId: KiloSessionId): Promise<void>;
  /**
   * Load the next page of older messages for the active session using the
   * stored cursor. Dedupes concurrent calls, never clears existing/live
   * messages, and classifies typed failures into `olderMessagesError`.
   * No-op when there is no cursor or a non-retryable terminal failure was
   * already surfaced for the active session.
   */
  loadOlderMessages(): Promise<void>;
  /**
   * Drop the oldest loaded older-page(s) from local storage while the retained
   * root transcript exceeds `RETAINED_MESSAGE_WINDOW`. Pops the oldest stack
   * entry, deletes its messages, restores the pre-page cursor, and re-arms
   * `hasOlderMessages` from that cursor. A terminal older-page latch and its
   * banner go with the rewind, because the restored cursor points at a page
   * that already loaded. Child rows in the shared storage do not count toward
   * the window. No-op below the window or with an empty stack. Never trims
   * the initial bounded page (it is not on the stack).
   */
  trimRetainedHistory(): void;
  /**
   * Merge a freshly fetched `associatedPr` (or null after an unlink) into the
   * current `fetchedSessionData` atom. Mobile calls this after a focus refetch.
   */
  updateFetchedAssociatedPr(pr: AssociatedPrData | null): void;
  /**
   * Merge the branch a live session metadata notification reports into the
   * current `fetchedSessionData` atom, so an open chat shows the branch the
   * agent is on rather than the one its snapshot had when it opened. The
   * notification covers every session the user owns, so a row for another chat
   * is ignored.
   */
  updateFetchedSessionBranch(kiloSessionId: KiloSessionId, branch: string): void;
  /**
   * Whether the server accepted the prompt, so the transcript owns its text and
   * the caller must not put it back in the composer. A confirmed row under the
   * client message id counts as accepted even when the response was lost: the
   * server already holds the message, so a restored draft beside that row would
   * show it twice and a second send would duplicate it.
   */
  send(input: {
    payload: SessionManagerSendPayload;
    attachments?: CloudAgentAttachments;
    /**
     * Ready file parts to forward to a remote CLI session. Distinct from the
     * cloud-only `attachments` field: cloud sessions use `attachments`, remote
     * sessions use `attachmentParts`. The gate is optimistic: a remote session
     * accepts parts while the CLI has not advertised the capability, and only
     * an explicit `capabilities.attachments: false` in its most recent
     * heartbeat rejects them. Session-manager enforces the gate — a non-null
     * payload for a session the CLI reported incapable (or for a non-remote
     * session) is rejected with a typed error before it can reach the
     * transport.
     */
    attachmentParts?: RemoteAttachmentPart[];
    /**
     * Fired synchronously after the optimistic user row is inserted, before the
     * transport round-trip. The composer uses it to clear the draft and unlock
     * so the prompt never renders in both the transcript and the input.
     */
    onOptimisticSend?: () => void;
    onModelUnavailable?: () => void;
  }): Promise<boolean>;
  setRemoteModelOverride(override: RemoteModelOverride | null): void;
  setCloudAgentModelOverride(override: CloudAgentModelOverride | null): void;
  retryRemoteModels(): void;
  retryRemoteCommands(): void;
  retryBackgroundActivity(): void;
  /** Read the wrapper inventory now, because the pushed activity state changed. */
  refreshBackgroundActivity(): void;
  createRemoteSession(input?: CreateRemoteSessionInput): Promise<KiloSessionId>;
  exitRemoteSession(): Promise<void>;
  interrupt(): Promise<void>;
  /** Drop one queued (not yet accepted) message by id without interrupting the active run. */
  cancelQueuedMessage(messageId: string): Promise<{ dropped: boolean }>;
  /**
   * Clear the active session's local transcript view only. Server-side history
   * is untouched and reappears on re-entry (`switchSession`). No-op without an
   * active session.
   */
  clearTranscript(): void;
  answerQuestion(requestId: string, answers: string[][]): Promise<void>;
  rejectQuestion(requestId: string): Promise<void>;
  respondToPermission(requestId: string, response: 'once' | 'always' | 'reject'): Promise<void>;
  acceptSuggestion(requestId: string, index: number): Promise<void>;
  dismissSuggestion(requestId: string): Promise<void>;
  /**
   * Record one message id as resolved by a successful retry so its row stops
   * showing, and persist the id (when a sink is configured) so a replayed
   * `cloud.message.failed` on the next open cannot bring it back. Used for a
   * failed delivery entry and for every row an accepted retry replaced: a
   * delivered user row and the failed response row it re-sent are both
   * hidden, and they stay hidden after a relaunch.
   *
   * `ownerSessionId` is the session that owned the retried row, captured by
   * the caller before the re-send. Pass it whenever the re-send was awaited:
   * the user can switch sessions while it is in flight, and the resolution
   * must be recorded against — and only against — the session it belongs to.
   * Omitted, the currently active session is assumed.
   */
  clearFailedMessage(messageId: string, ownerSessionId?: KiloSessionId): void;
  /**
   * Mark a failed row as superseded by a re-send that is still in flight, for
   * the session that owns the row. The row stops rendering from this call, so
   * the caller makes it in the same tap as the retry instead of waiting for the
   * transport round-trip, which would render the prompt twice for its duration.
   * The mark is removed by `unmarkMessageSuperseded` when the re-send is
   * rejected and replaced by the resolved record when it is accepted.
   */
  markMessageSuperseded(messageId: string, ownerSessionId: KiloSessionId): void;
  /**
   * Undo `markMessageSuperseded` after a re-send was rejected: nothing was
   * delivered, so the failed row must render again with its retry control.
   */
  unmarkMessageSuperseded(messageId: string, ownerSessionId: KiloSessionId): void;
  createAndStart(input: PrepareInput): Promise<void>;
  clearError(): void;
  destroy(): void;
  atoms: SessionManagerAtoms;
};

export type SpawnedSessionOpenOptions = {
  /** How long after `noteSpawnedSession` a NOT_FOUND still counts as "not readable yet". */
  graceMs: number;
  /** Delay before re-opening a session that answered NOT_FOUND inside the window. */
  retryDelayMs?: number;
  /** Cap on NOT_FOUND retries per spawned session, so a missing row still surfaces. */
  maxAttempts?: number;
};

const DEFAULT_SPAWNED_RETRY_DELAY_MS = 1_000;
const DEFAULT_SPAWNED_MAX_ATTEMPTS = 10;

/**
 * Terminal not-available text for a session the backend answered 404, used by
 * the child hydration path and by a denied root open.
 */
const CHILD_SESSION_NOT_FOUND_MESSAGE = statusMessageFor('child-session-not-found');

type FormattedErrorDetail = { message: string; code: SdkStatusMessageCode; detail?: string };

function codedError(code: SdkStatusMessageCode, detail?: string): FormattedErrorDetail {
  return { message: statusMessageFor(code), code, ...(detail === undefined ? {} : { detail }) };
}

function codedIndicator(
  type: SessionStatusIndicator['type'],
  code: SdkStatusMessageCode,
  message?: string
): SessionStatusIndicator {
  return {
    type,
    message: message ?? statusMessageFor(code),
    timestamp: Date.now(),
    ...(message === undefined ? { code } : {}),
  };
}

const MAX_ERROR_DETAIL_CHARS = 240;
const TRANSPORT_ERROR_TEXT =
  /failed to fetch|fetch failed|network ?error|load failed|econn(refused|reset)|socket (hang up|closed)/i;

/**
 * The server's own reason for a failure the SDK has no copy for. It rides along
 * as an optional detail so clients that render only `message` keep their exact
 * current text, while a client that wants the cause can show it.
 */
function serverErrorReason(message: string | undefined): string | undefined {
  if (message === undefined) return undefined;
  const reason = message.replaceAll(/\s+/g, ' ').trim().slice(0, MAX_ERROR_DETAIL_CHARS);
  if (reason === '' || reason === statusMessageFor('generic-error')) return undefined;
  if (TRANSPORT_ERROR_TEXT.test(reason)) return undefined;
  return reason;
}

/**
 * Pairs the SDK's English failure copy with a stable, locale-free code so a
 * localized client can render its own text. `formatError` remains the single
 * string seam the web app renders.
 */
function formatErrorDetail(err: unknown): FormattedErrorDetail {
  const r = errorShapeSchema.safeParse(err);
  if (r.success) {
    if (isSelectedModelUnavailableMessage(r.data.message)) {
      return codedError('selected-model-unavailable');
    }
    const fields = readCloudAgentErrorFields(err);
    const { code, httpStatus } = fields;
    if (code === 'PAYMENT_REQUIRED' || httpStatus === 402)
      return codedError('insufficient-credits');
    if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') return codedError('not-authorized');
    if (code === 'NOT_FOUND') return codedError('service-unavailable');
    if (code === 'CONFLICT' || httpStatus === 409) {
      if (r.data.message === WORKSPACE_DELETING) return codedError('workspace-deleting');
      return codedError('previous-task-in-progress');
    }
    if (code === 'SERVICE_UNAVAILABLE' || httpStatus === 503)
      return codedError('service-temporarily-unavailable');
    // The numeric JSON-RPC `shape.code` is a server answer, not a code, so it
    // reaches this branch through `answeredByServer`.
    if (code !== undefined || httpStatus !== undefined || fields.answeredByServer)
      return codedError('generic-error', serverErrorReason(r.data.message));
    // `errorShapeSchema` uses `.passthrough()`, so `safeParse` succeeds on any
    // object — including plain `Error` instances whose own properties satisfy
    // the schema vacuously. Fall through to the transport-level checks below
    // when neither `code` nor `httpStatus` is present so genuine connection
    // failures keep their existing wording.
  }
  if (err instanceof Error) {
    if (err.message.includes('ECONNREFUSED') || err.message.includes('fetch failed'))
      return codedError('connection-lost');
    return codedError('connection-failed');
  }
  return codedError('generic-error');
}

function formatError(err: unknown): string {
  return formatErrorDetail(err).message;
}

function isMessageStreaming(msg: StoredMessage): boolean {
  if (msg.info.role === 'assistant' && msg.info.error) return false;
  if (msg.info.role === 'assistant' && !msg.info.time.completed) return true;
  return msg.parts.some(part => {
    if (part.type === 'text' || part.type === 'reasoning')
      return part.time !== undefined && part.time.end === undefined;
    if (part.type === 'tool')
      return part.state.status === 'pending' || part.state.status === 'running';
    return false;
  });
}

/**
 * Build optimistic file parts for a just-sent user message. Remote sessions
 * carry full `RemoteAttachmentPart` info (mime/filename/url); cloud-agent
 * `attachments` carry only filenames, so those parts render as filename-only
 * placeholders until the server echoes the authoritative parts.
 *
 * For cloud-agent attachments the `url` records a reconstructable
 * `cloud-agent://<messageUuid>/<filename>` reference so a cancel-restore can
 * recover the original upload path (`attachments.path`) and remote filename
 * and re-admit the already-uploaded object on the next send. The mobile
 * resolver recognizes that form; the file-part renderer does not treat it as
 * a fetchable URL, so the optimistic part still renders as a placeholder.
 */
const CLOUD_AGENT_RESTORE_URL_PREFIX = 'cloud-agent://';

function buildOptimisticFileParts(
  messageId: string,
  sessionId: string,
  input: { attachments?: CloudAgentAttachments; attachmentParts?: RemoteAttachmentPart[] }
): FilePart[] {
  if (input.attachmentParts && input.attachmentParts.length > 0) {
    return input.attachmentParts.map((part, index) => ({
      id: `${messageId}-file-${index}`,
      sessionID: sessionId,
      messageID: messageId,
      type: 'file',
      mime: part.mime,
      filename: part.filename,
      url: part.url,
      synthetic: true,
    }));
  }
  if (input.attachments && input.attachments.files.length > 0) {
    const attachments = input.attachments;
    return attachments.files.map((filename, index) => ({
      id: `${messageId}-file-${index}`,
      sessionID: sessionId,
      messageID: messageId,
      type: 'file',
      mime: '',
      filename,
      url: `${CLOUD_AGENT_RESTORE_URL_PREFIX}${attachments.path}/${filename}`,
      synthetic: true,
    }));
  }
  return [];
}

/**
 * Materialize the optimistic user message row at send time so the transcript
 * renders the prompt (and files) before the server or CLI echoes it back.
 * Mirrors `synthesizeQueuedUserMessage`'s shape so the authoritative
 * `message.updated` overwrites it by id.
 *
 * The row is marked `synthetic` (the same Kilo extension the optimistic text
 * and file parts carry) until a server record replaces it: when the
 * authoritative update never lands — the wrapper's publications can all be
 * rejected (`event_batch_rejected`) — the transcript must treat the row as an
 * unconfirmed submission (render once, typed failure footer on a recorded
 * failed run), not as a confirmed user message.
 */
function insertOptimisticUserMessage(input: {
  storage: JotaiSessionStorage;
  sessionId: string;
  messageId: string;
  messageText: string;
  attachments?: CloudAgentAttachments;
  attachmentParts?: RemoteAttachmentPart[];
}): void {
  const { storage, sessionId, messageId, messageText } = input;
  const { message: syntheticMessage, part: textPart } = createSyntheticUserMessage({
    messageId,
    sessionId,
    text: messageText,
  });
  runStorageBatch(storage, () => {
    storage.upsertMessage(syntheticMessage);
    storage.upsertPart(messageId, textPart);
    for (const filePart of buildOptimisticFileParts(messageId, sessionId, input)) {
      storage.upsertPart(messageId, filePart);
    }
  });
}

function toModelSelection(model: ModelRef, variant?: string): ModelSelection {
  return { model, ...(variant ? { variant } : {}) };
}

function modelSelectionsEqual(a: ModelSelection | null, b: ModelSelection | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return modelRefsEqual(a.model, b.model) && a.variant === b.variant;
}

function deliveryStatesEqual(a: MessageDeliveryState, b: MessageDeliveryState): boolean {
  if (a === b) return true;
  if (a.status !== b.status) return false;
  if (a.status === 'queued' || b.status === 'queued') return true;
  return (
    a.error === b.error && a.reason === b.reason && (a.attempts ?? null) === (b.attempts ?? null)
  );
}

/**
 * Schedule a timer that must not keep a Node process alive on its own. The
 * interrupt guard's expiry only withholds a possible error, so a host that is
 * otherwise done must be able to shut down while it is pending. Browsers and
 * React Native expose no `unref`, and there the choice is moot.
 */
function scheduleUnrefdTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, delayMs);
  const handle: unknown = timer;
  if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
    const unref = handle.unref;
    if (typeof unref === 'function') unref.call(handle);
  }
  return timer;
}

/**
 * True when two delivery maps describe the same queue. The service state mutates
 * one shared map in place, so its identity says nothing about change; only the
 * entries do. Comparing them keeps unrelated notifications (a streamed step
 * output, a stale preparation event) from replacing `pendingMessagesAtom` with
 * an equivalent new map and invalidating every dependent atom.
 */
function pendingDeliveryStatesEqual(
  a: ReadonlyMap<string, MessageDeliveryState>,
  b: ReadonlyMap<string, MessageDeliveryState>
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [messageId, state] of a) {
    const other = b.get(messageId);
    if (other === undefined || !deliveryStatesEqual(state, other)) return false;
  }
  return true;
}

/** True when two request lists name the same requests in the same order. */
function sameRequestIds(
  a: readonly { requestId: string }[],
  b: readonly { requestId: string }[]
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((entry, index) => entry.requestId === b[index]?.requestId);
}

/**
 * Composer readiness from the session's cloud status. No reported status yet,
 * a settled agent, or a failed cloud status all count as ready; an active
 * cloud-agent session stays ready while the infrastructure prepares or
 * finalizes, because the CLI queues those sends.
 */
function isCloudReady(
  cloudStatus: CloudStatus | null,
  sessionType: ActiveSessionType | null
): boolean {
  return (
    cloudStatus === null ||
    cloudStatus.type === 'ready' ||
    cloudStatus.type === 'error' ||
    (sessionType === 'cloud-agent' &&
      (cloudStatus.type === 'preparing' || cloudStatus.type === 'finalizing'))
  );
}

/**
 * Build the transport payload for one send from the snapshot values `send`
 * captured before any await. Pure: no atom reads, no state writes — the
 * branch shape and model precedence must stay in lockstep with the
 * prompt/command sends in `send`.
 */
function buildTransportPayload(args: {
  payload: SessionManagerSendPayload;
  sessionType: ActiveSessionType | null;
  remoteModelOverride: RemoteModelOverride | null;
  cloudAgentModelOverride: CloudAgentModelOverride | null;
  sessionConfig: SessionConfig | null;
}): TransportSendPayload {
  const {
    payload: input,
    sessionType,
    remoteModelOverride,
    cloudAgentModelOverride,
    sessionConfig,
  } = args;
  if (sessionType === 'remote') {
    if (input.type === 'command') {
      return {
        type: 'command',
        command: input.command,
        arguments: input.arguments,
      };
    }
    return {
      type: 'prompt',
      prompt: input.prompt,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(remoteModelOverride
        ? {
            model: remoteModelOverride.selection.model,
            ...(remoteModelOverride.selection.variant
              ? { variant: remoteModelOverride.selection.variant }
              : {}),
          }
        : {}),
    };
  }
  const payloadMode = input.mode;
  const runtimeAgent = payloadMode
    ? sessionConfig?.runtimeAgents?.find(agent => agent.slug === payloadMode)
    : undefined;
  const pinnedModel = runtimeAgent?.model?.trim() || undefined;
  const pinnedVariant = pinnedModel ? runtimeAgent?.variant?.trim() || undefined : undefined;
  const cloudModel = pinnedModel ?? cloudAgentModelOverride?.model ?? input.model;
  const cloudVariant = pinnedModel
    ? pinnedVariant
    : cloudAgentModelOverride
      ? cloudAgentModelOverride.variant
      : input.variant;
  return {
    ...(input.type === 'command'
      ? { type: 'command' as const, command: input.command, arguments: input.arguments }
      : { type: 'prompt' as const, prompt: input.prompt }),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(cloudModel ? { model: { providerID: 'kilo', modelID: cloudModel } } : {}),
    ...(cloudModel && cloudVariant ? { variant: cloudVariant } : {}),
  };
}

/**
 * Mutable state of one session open: the generations it checks, the storage it
 * paints into, and the cache-read flags its metadata failure path and its
 * deferred cache read share.
 */
type SessionOpen = {
  initialPageRead?: Promise<SnapshotRead>;
  initialPageApplied?: SessionSnapshotPage;
  denied: boolean;
  initialResolvedSession: ResolvedSession | null;
  kiloSessionId: KiloSessionId;
  expectedGeneration: number;
  preserveTranscript: boolean;
  initialPageGeneration: number;
  storage: JotaiSessionStorage;
  resolvedFailures: Set<string>;
  pendingSendConfirmationsReady: Promise<void>;
  /** False once live replay can start, so a slower cache cannot overwrite it. */
  acceptCachedPage: boolean;
  cachedPageApplied: boolean;
  cacheReadPending: boolean;
  surfaceDeferredOpenFailure: (() => void) | null;
};

/** The per-open transport callbacks passed to `createCloudAgentSession`. */
type OpenSessionCallbacks = Pick<
  CloudAgentSessionConfig,
  | 'onSessionCreated'
  | 'onSessionUpdated'
  | 'onQuestionAsked'
  | 'onQuestionResolved'
  | 'onPermissionAsked'
  | 'onPermissionResolved'
  | 'onSuggestionAsked'
  | 'onSuggestionResolved'
  | 'onResolved'
  | 'onRemoteModelStateChange'
  | 'onRemoteCommandStateChange'
  | 'onComposerCapabilityChange'
  | 'onCliCapabilitiesReported'
  | 'onReplayComplete'
  | 'onBranchChanged'
  | 'onError'
  | 'onChildSessionError'
  | 'onMessageFailed'
  | 'onEvent'
>;

/**
 * Every callback of one open, present rather than optional, so the fence below
 * must list them all: an omission is a type error, not an unguarded callback.
 */
type OpenSessionHandlers = {
  [K in keyof OpenSessionCallbacks]-?: NonNullable<OpenSessionCallbacks[K]>;
};

function createSessionManager(config: CreateSessionManagerConfig): SessionManager {
  const { store } = config;

  // In-flight optimistic user-message ids for the active remote session. New
  // CLIs echo our generated id back; old CLIs assign their own, so this Set
  // (not a single flag) lets us retarget each optimistic row to the
  // authoritative message exactly once.
  const remoteOptimisticIds = new Set<string>();

  const sessionStorageAtom = atom<JotaiSessionStorage | null>(null);
  const rootSessionIdAtom = atom<string | null>(null);

  const isStreamingAtom = atom(false);
  const isLoadingAtom = atom(false);
  /**
   * True while the transcript on screen is a cached page (`readCachedSnapshotPage`
   * or a preserved transcript across a metadata-retry) that the live transport
   * has not caught up with yet: the rows are readable, but the session's current
   * transcript is still being fetched. Drives the inline refresh indicator.
   * Callers without a cached-page reader never set it, so their
   * behavior is unchanged. It clears when the live transcript lands — the page
   * callback when one is configured, otherwise the replayed `session.created`
   * — and on an error, a transcript clear, or a session reset.
   */
  const isRefreshingCachedTranscriptAtom = atom(false);
  const cachedTranscriptSessionIdAtom = atom<string | null>(null);
  const isReplayingLiveHistoryAtom = atom(true);
  const isReadOnlyAtom = atom(false);
  // False while no session is active; once a session resolves the gate is
  // computed optimistically (see `recomputeSupportsAttachments`), so a remote
  // session whose CLI has not advertised `capabilities.attachments` still
  // reports supported — for a consumer that declared it can deliver remote
  // attachment parts (`supportsRemoteAttachmentParts`). A consumer without
  // that path (web) keeps remote sessions unsupported.
  const supportsAttachmentsAtom = atom(false);
  const activeSessionTypeAtom = atom<ActiveSessionType | null>(null);
  const remoteModelStateAtom = atom<RemoteModelState>(EMPTY_REMOTE_MODEL_STATE);
  const remoteCommandStateAtom = atom<RemoteCommandState>(EMPTY_REMOTE_COMMAND_STATE);
  const observedModelAtom = atom<ModelSelection | null>(null);
  const remoteModelOverrideAtom = atom<RemoteModelOverride | null>(null);
  const cloudAgentModelOverrideAtom = atom<CloudAgentModelOverride | null>(null);
  const canSendAtom = atom(false);
  const canInterruptAtom = atom(false);
  const statusIndicatorAtom = atom<SessionStatusIndicator | null>(null);
  const errorAtom = atom<string | null>(null);
  const failedHistoryKindAtom = atom<SnapshotHistoryFailure | null>(null);
  const questionAtom = atom<QuestionState | null>(null);
  const sessionInfoAtom = atom<SessionInfo | null>(null);
  const sessionIdAtom = atom<CloudAgentSessionId | null>(null);
  const activityAtom = atom<SessionActivity>({ type: 'connecting' });
  const agentStatusAtom = atom<AgentStatus>({ type: 'idle' });
  const cloudStatusAtom = atom<CloudStatus | null>(null);
  const setupLogAtom = atom<readonly string[]>([]);
  const preparationAttemptsAtom = atom<readonly PreparationAttempt[]>([]);
  const commitsAtom = atom<readonly SessionCommit[]>([]);
  const transcriptRows = createTranscriptRowRestore(store, {
    preparationAttempts: preparationAttemptsAtom,
    commits: commitsAtom,
  });
  const sessionConfigAtom = atom<SessionConfig | null>(null);
  const sessionTypeAtom = atom<ActiveSessionType | null>(null);
  const chatUIAtom = atom<{ shouldAutoScroll: boolean }>({ shouldAutoScroll: true });
  const activeQuestionAtom = atom<StandaloneQuestion | null>(null);
  const permissionAtom = atom<PermissionState | null>(null);
  const activePermissionAtom = atom<StandalonePermission | null>(null);
  const pendingQuestionsAtom = atom<readonly StandaloneQuestion[]>([]);
  const backgroundActivityAtom = atom<BackgroundActivityState>({ status: 'inactive' });
  const agentBoardAtom = atom<AgentBoardState>({ status: 'inactive' });
  const pendingPermissionsAtom = atom<readonly StandalonePermission[]>([]);
  const unreadableQuestionsAtom = atom<readonly UnreadableQuestionState[]>([]);
  const unreadablePermissionsAtom = atom<readonly UnreadablePermissionState[]>([]);
  const suggestionAtom = atom<SuggestionState | null>(null);
  const activeSuggestionAtom = atom<StandaloneSuggestion | null>(null);
  const pendingMessagesAtom = atom<ReadonlyMap<string, MessageDeliveryState>>(new Map());
  const sendingMessageIdsAtom = atom<ReadonlySet<string>>(new Set<string>());
  const failedPromptAtom = atom<string | null>(null);
  const billingFailureAtom = atom<CustomerBillingFailure | null>(null);
  const deliveredFailedPromptAtom = atom<DeliveredFailedPrompt | null>(null);
  let deliveredFailedPromptSequence = 0;
  const fetchedSessionDataAtom = atom<FetchedSessionData | null>(null);
  /**
   * Catalog of kilo slash commands the wrapper has reported. Populated by
   * `commands.available` events sent on every /stream connect (cached in the
   * DO) and on every wrapper push. Empty list = wrapper hasn't reported yet.
   */
  const availableCommandsAtom = atom<SlashCommandInfo[]>([]);
  /**
   * Bound status reported with the catalog: present only when the wrapper
   * bounded it, so the composer can say that rows are missing instead of
   * hiding them silently. Cleared with the catalog.
   */
  const availableCommandsCatalogStatusAtom = atom<SlashCommandCatalogStatus | null>(null);
  const worktreeChangesRefreshAtom = atom<WorktreeChangesRefresh | null>(null);
  const workspaceArtifactsRefreshAtom = atom<WorkspaceArtifactsRefresh | null>(null);
  const childSessionHydrationStatesAtom = atom<Map<string, ChildSessionHydrationState>>(new Map());
  const childSessionErrorsAtom = atom<Map<string, string>>(new Map());
  const childSessionStatusesAtom = atom<ReadonlyMap<string, SessionStatus>>(new Map());
  const hasOlderMessagesAtom = atom<boolean>(false);
  const isLoadingOlderMessagesAtom = atom<boolean>(false);
  const olderMessagesErrorAtom = atom<OlderMessagesError | null>(null);
  const olderMessagesOmittedItemCountAtom = atom<number>(0);
  const transcriptClearedAtom = atom(false);

  // Bumped whenever the active session or its resolved-delivery record changes,
  // so the read-only projection below re-derives on a switch, on a recorded
  // retry, and on the durable seed. A storage read cannot serve as the trigger:
  // a cached re-open preserves the storage object, and `destroy` nulls it
  // before clearing the active session id.
  const resolvedDeliveryFailuresRevisionAtom = atom(0);
  /**
   * Read-only projections of the two per-session records below, each re-derived
   * only on a session switch or a revision bump (see
   * `createRevisionedSetProjection` for why a bump must change the identity).
   */
  const projectResolvedDeliveryFailures = createRevisionedSetProjection<KiloSessionId>(
    sessionId => resolvedDeliveryFailuresBySession.get(sessionId),
    EMPTY_RESOLVED_DELIVERY_FAILURES
  );
  const projectSupersededInFlight = createRevisionedSetProjection<KiloSessionId>(
    sessionId => supersededInFlightBySession.get(sessionId),
    EMPTY_SUPERSEDED_IN_FLIGHT
  );
  /**
   * Ids whose delivery failure the user resolved by retrying, for the active
   * session. A superseded row must stay hidden after the screen that hosted
   * the retry unmounts: only a client-materialised ghost is deleted from
   * storage, so a server-confirmed failed row is still history and would
   * render again beside the retry's own row. The durable record seeded on open
   * is the cross-launch source, and this projection is how the transcript
   * filter reaches it.
   */
  const resolvedDeliveryFailuresAtom = atom<ReadonlySet<string>>(get =>
    projectResolvedDeliveryFailures(activeSessionId, get(resolvedDeliveryFailuresRevisionAtom))
  );

  // Bumped whenever the active session's in-flight supersede record changes: on
  // a mark, an unmark, an accepted resolution, a session switch, and a destroy.
  // Same reason for a revision trigger as `resolvedDeliveryFailuresRevisionAtom`.
  const supersededInFlightRevisionAtom = atom(0);
  /**
   * Ids whose failed row a re-send superseded while it is still in flight, for
   * the active session.
   */
  const supersededInFlightMessageIdsAtom = atom<ReadonlySet<string>>(get =>
    projectSupersededInFlight(activeSessionId, get(supersededInFlightRevisionAtom))
  );

  // Memoized per-row StoredMessage objects. Reused while both `info` and the
  // parts array keep the same reference, so unchanged rows keep object identity
  // across a delta on another row (React.memo relies on this).
  const storedMessageMemo = new Map<string, StoredMessage>();

  function memoizedStoredMessage(id: string, info: MessageInfo, parts: Part[]): StoredMessage {
    const cached = storedMessageMemo.get(id);
    if (cached !== undefined && cached.info === info && cached.parts === parts) {
      return cached;
    }
    const next: StoredMessage = { info, parts };
    storedMessageMemo.set(id, next);
    return next;
  }

  function pruneStoredMessageMemo(ids: readonly string[]): void {
    const idSet = new Set(ids);
    for (const id of storedMessageMemo.keys()) {
      if (!idSet.has(id)) storedMessageMemo.delete(id);
    }
  }

  function sameMessageRows(
    previous: readonly StoredMessage[],
    next: readonly StoredMessage[]
  ): boolean {
    if (previous.length !== next.length) return false;
    for (let i = 0; i < next.length; i++) {
      if (previous[i] !== next[i]) return false;
    }
    return true;
  }

  let previousOrderedMessageIds: readonly string[] = [];
  // The messages map is a stable reference now: a row upsert rewrites it in
  // place and republishes through `messagesRevision`, so every derivation that
  // reads a row must subscribe to the revision too.
  const orderedMessageIdsAtom = atom(get => {
    const storage = get(sessionStorageAtom);
    if (storage) get(storage.atoms.messagesRevision);
    const next = storage
      ? orderMessageIds(get(storage.atoms.messageIds), get(storage.atoms.messages))
      : [];
    if (
      next.length === previousOrderedMessageIds.length &&
      next.every((id, index) => id === previousOrderedMessageIds[index])
    ) {
      return previousOrderedMessageIds;
    }
    previousOrderedMessageIds = next;
    return next;
  });
  let previousMessagesList: StoredMessage[] | null = null;
  // Only the latest list change is ever queried against the previous split, so
  // one slot holds the leading unchanged-row count and the list it replaced.
  // A WeakMap keyed by each new list would keep the previous list alive through
  // its value, chaining every transcript list for the session's lifetime.
  let messagesListChangeHint: {
    list: StoredMessage[];
    previousList: StoredMessage[];
    unchangedLeadingCount: number;
  } | null = null;
  const messagesListAtom = atom<StoredMessage[]>(get => {
    const storage = get(sessionStorageAtom);
    const out: StoredMessage[] = [];
    if (storage) {
      const ids = get(orderedMessageIdsAtom);
      const msgMap = get(storage.atoms.messages);
      get(storage.atoms.messagesRevision);
      const partsMap = get(storage.atoms.parts);
      get(storage.atoms.partsRevision);
      const rootSessionId = get(rootSessionIdAtom);
      for (const id of ids) {
        const info = msgMap.get(id);
        if (!info) continue;
        if (rootSessionId !== null && info.sessionID !== rootSessionId) continue;
        out.push(memoizedStoredMessage(id, info, partsMap.get(id) ?? EMPTY_PARTS));
      }
      pruneStoredMessageMemo(ids);
    }
    if (previousMessagesList !== null) {
      const sharedLength = Math.min(previousMessagesList.length, out.length);
      let unchangedLeadingCount = 0;
      while (
        unchangedLeadingCount < sharedLength &&
        previousMessagesList[unchangedLeadingCount] === out[unchangedLeadingCount]
      ) {
        unchangedLeadingCount++;
      }
      if (previousMessagesList.length === out.length && unchangedLeadingCount === out.length) {
        return previousMessagesList;
      }
      messagesListChangeHint = {
        list: out,
        previousList: previousMessagesList,
        unchangedLeadingCount,
      };
    } else {
      messagesListChangeHint = null;
    }
    previousMessagesList = out;
    return out;
  });

  const notStreaming = (msg: StoredMessage) => !isMessageStreaming(msg);
  let previousTranscriptSplit: ContiguousPrefixSplit<StoredMessage> | null = null;
  let previousTranscriptSplitSource: StoredMessage[] | null = null;
  /**
   * The one contiguous-prefix split of the message list, shared by the two
   * halves below so a list change scans it once instead of once per half. A
   * streaming delta leaves the completed prefix untouched, so the splitter
   * reuses it and only evaluates and slices the dynamic tail. Anything the
   * change hint cannot prove falls back to a full scan.
   */
  const contiguousTranscriptSplitAtom = atom(get => {
    const items = get(messagesListAtom);
    if (previousTranscriptSplit !== null && previousTranscriptSplitSource === items) {
      return previousTranscriptSplit;
    }
    const hint = messagesListChangeHint;
    const unchangedLeadingCount =
      previousTranscriptSplit !== null &&
      previousTranscriptSplitSource !== null &&
      hint !== null &&
      hint.list === items &&
      hint.previousList === previousTranscriptSplitSource
        ? hint.unchangedLeadingCount
        : 0;
    const next = splitByContiguousPrefixIncremental(
      items,
      notStreaming,
      previousTranscriptSplit,
      unchangedLeadingCount
    );
    previousTranscriptSplit = next;
    previousTranscriptSplitSource = items;
    return next;
  });
  let previousStaticMessages: StoredMessage[] | null = null;
  const staticMessagesAtom = atom(get => {
    const next = get(contiguousTranscriptSplitAtom).staticItems;
    if (previousStaticMessages !== null && sameMessageRows(previousStaticMessages, next)) {
      return previousStaticMessages;
    }
    previousStaticMessages = next;
    return next;
  });
  let previousDynamicMessages: StoredMessage[] | null = null;
  const dynamicMessagesAtom = atom(get => {
    const next = get(contiguousTranscriptSplitAtom).dynamicItems;
    if (previousDynamicMessages !== null && sameMessageRows(previousDynamicMessages, next)) {
      return previousDynamicMessages;
    }
    previousDynamicMessages = next;
    return next;
  });
  const totalCostAtom = atom(get => {
    let t = 0;
    for (const m of get(messagesListAtom)) if (m.info.role === 'assistant') t += m.info.cost;
    return t;
  });
  const contextUsageAtom = atom(get => findLatestContextUsage(get(messagesListAtom)));

  type ChildSessionRowProjection = { id: string; info: MessageInfo; parts: Part[] };
  type ChildSessionMessagesGroup = {
    rows: ChildSessionRowProjection[];
    messages: StoredMessage[];
  };
  const EMPTY_CHILD_MESSAGES_GETTER = (): StoredMessage[] => EMPTY_CHILD_MESSAGES;
  let childMessagesStorage: JotaiSessionStorage | null = null;
  let childMessagesRootSessionId: string | null = null;
  let childMessagesProjection: ChildSessionRowProjection[] = [];
  let childMessagesGetter: ((childSessionId: string) => StoredMessage[]) | null = null;
  let childMessagesBySession = new Map<string, ChildSessionMessagesGroup>();

  const sameChildSessionRows = (
    previous: readonly ChildSessionRowProjection[],
    next: readonly ChildSessionRowProjection[]
  ): boolean => {
    if (previous.length !== next.length) return false;
    for (let i = 0; i < next.length; i++) {
      const previousRow = previous[i];
      const nextRow = next[i];
      if (
        previousRow === undefined ||
        nextRow === undefined ||
        previousRow.id !== nextRow.id ||
        previousRow.info !== nextRow.info ||
        previousRow.parts !== nextRow.parts
      ) {
        return false;
      }
    }
    return true;
  };

  const childMessagesAtom = atom(get => {
    const storage = get(sessionStorageAtom);
    const rootSessionId = get(rootSessionIdAtom);
    if (!storage) {
      childMessagesStorage = null;
      childMessagesRootSessionId = rootSessionId;
      childMessagesProjection = [];
      childMessagesGetter = EMPTY_CHILD_MESSAGES_GETTER;
      childMessagesBySession = new Map();
      return EMPTY_CHILD_MESSAGES_GETTER;
    }
    const ids = get(orderedMessageIdsAtom);
    const msgMap = get(storage.atoms.messages);
    get(storage.atoms.messagesRevision);
    const partsMap = get(storage.atoms.parts);
    get(storage.atoms.partsRevision);
    pruneStoredMessageMemo(ids);

    const projection: ChildSessionRowProjection[] = [];
    for (const id of ids) {
      const info = msgMap.get(id);
      if (!info) continue;
      if (rootSessionId !== null && info.sessionID === rootSessionId) continue;
      projection.push({ id, info, parts: partsMap.get(id) ?? EMPTY_PARTS });
    }

    const lifetimeMatches =
      childMessagesGetter !== null &&
      childMessagesStorage === storage &&
      childMessagesRootSessionId === rootSessionId;
    const signatureMatches =
      childMessagesProjection.length === projection.length &&
      projection.every((row, index) => {
        const previousRow = childMessagesProjection[index];
        return (
          previousRow !== undefined &&
          previousRow.id === row.id &&
          previousRow.info === row.info &&
          previousRow.parts === row.parts
        );
      });

    if (lifetimeMatches && signatureMatches && childMessagesGetter !== null) {
      return childMessagesGetter;
    }

    const previousBySession = childMessagesBySession;
    const groupedRows = new Map<string, ChildSessionRowProjection[]>();
    for (const row of projection) {
      const childSessionId = row.info.sessionID;
      const group = groupedRows.get(childSessionId);
      if (group === undefined) {
        groupedRows.set(childSessionId, [row]);
      } else {
        group.push(row);
      }
    }
    const nextBySession = new Map<string, ChildSessionMessagesGroup>();
    for (const [childSessionId, rows] of groupedRows) {
      const previous = previousBySession.get(childSessionId);
      if (previous !== undefined && sameChildSessionRows(previous.rows, rows)) {
        nextBySession.set(childSessionId, previous);
        continue;
      }
      nextBySession.set(childSessionId, {
        rows,
        messages: rows.map(row => memoizedStoredMessage(row.id, row.info, row.parts)),
      });
    }
    childMessagesBySession = nextBySession;
    const bySession = nextBySession;
    childMessagesStorage = storage;
    childMessagesRootSessionId = rootSessionId;
    childMessagesProjection = projection;
    childMessagesGetter = (childSessionId: string): StoredMessage[] =>
      bySession.get(childSessionId)?.messages ?? EMPTY_CHILD_MESSAGES;
    return childMessagesGetter;
  });
  const childSessionHydrationStateAtom = atom(get => {
    const states = get(childSessionHydrationStatesAtom);
    return (childSessionId: string): ChildSessionHydrationState =>
      states.get(childSessionId) ?? IDLE_CHILD_SESSION_HYDRATION_STATE;
  });
  const childSessionErrorAtom = atom(get => {
    const errors = get(childSessionErrorsAtom);
    return (childSessionId: string): string | null => errors.get(childSessionId) ?? null;
  });
  const childSessionStatusAtom = atom(get => {
    const statuses = get(childSessionStatusesAtom);
    return (childSessionId: string): SessionStatus | undefined => statuses.get(childSessionId);
  });

  let activeSessionId: KiloSessionId | null = null;
  let switchGeneration = 0;
  let workspacePreparationSettledRevision = 0;
  let currentSession: CloudAgentSession | null = null;
  /**
   * Delivery failures the user already retried, kept per session so a
   * resolution recorded while another session was active still suppresses the
   * replayed failure when the user switches back — before the fire-and-forget
   * durable write lands, or if it never does. The active session's set is the
   * one its live session predicate reads; `resolvedFailuresForSession` is the
   * only way to reach any set.
   */
  const resolvedDeliveryFailuresBySession = new Map<KiloSessionId, Set<string>>();
  /**
   * Failed rows a re-send superseded while it is still in flight, keyed by the
   * session that owns the row. The transcript filter needs the row hidden
   * before the accepted resolution can be recorded, and keeping the record per
   * session is what makes the hide survive a switch away and back — the screen
   * that hosted the retry may not be the one that renders the row again. An
   * entry is removed on either outcome, so this map only ever holds the
   * sessions with a re-send in flight and needs no eviction bound.
   */
  const supersededInFlightBySession = new Map<KiloSessionId, Set<string>>();
  /**
   * The prompt a failed send removed from the transcript, and the message id it
   * was sent under, keyed by the session that owned the optimistic row. The
   * composer clears its draft when the row is inserted, so a failure has to hand
   * the text back to the session that sent it — and `switchSession` may already
   * have retargeted the manager to another session by then. The record is
   * restored into the composer when that session becomes active again and is
   * dropped by a send from it that the server accepts.
   *
   * The message id is what settles the one case the send call cannot: a failure
   * whose response was lost although the server accepted the message. The
   * confirmed row then arrives later (a live update or a page load) under that
   * id, and the text the caller put back must be withdrawn instead of staying as
   * a draft beside the delivered message (see `deliveredFailedPromptAtom`).
   */
  const failedPromptBySession = new Map<KiloSessionId, { text: string; messageId: string }>();
  /**
   * Session ids the server answered as not available. Insertion order is the
   * eviction order (`rememberDeniedSession`).
   */
  const deniedSessionIds = new Set<KiloSessionId>();
  const spawnedSessions = new Map<KiloSessionId, { attempts: number; spawnedAt: number }>();
  const spawnedRetryTimers = new Map<KiloSessionId, ReturnType<typeof setTimeout>>();
  let activeSessionType: ActiveSessionType | null = null;
  /**
   * Latest per-session capabilities reported by the live CLI transport's
   * `onCliCapabilitiesReported` callback. Captured here so the
   * `supportsAttachments` gate can be recomputed on every heartbeat-driven
   * capability change (upgrade, downgrade, reconnect, absent) — not only at
   * the initial `onResolved` moment. `undefined` means the CLI has not
   * reported any (older CLIs, mid-reconnect, or a session that the active
   * CLI no longer claims); the gate treats that as supported.
   */
  let currentCapabilities: { attachments?: boolean | undefined } | undefined = undefined;
  let observedModelSource: ObservedModelSource | null = null;
  // True while a connect/reconnect cycle is still replaying its message
  // history; false once live events are flowing. See clearOverrideIfDiverged.
  let remoteHistoryReplaying = true;
  function setRemoteHistoryReplaying(replaying: boolean): void {
    remoteHistoryReplaying = replaying;
    store.set(isReplayingLiveHistoryAtom, replaying);
  }
  /**
   * Session captured at the start of an interrupt call. While non-null, an
   * `onError("Aborted")` from this session is suppressed — it was produced by
   * the manager's own `interrupt()`. A real transport error or an Aborted from
   * a different/late session still sets errorAtom normally. The guard lives
   * until that Aborted arrives, the interrupt rejects, the session resets, or
   * `INTERRUPT_ABORT_SUPPRESSION_MS` passes after the interrupt settled.
   */
  let pendingInterruptSession: CloudAgentSession | null = null;
  let pendingInterruptClearTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Drop the one-shot abort guard, including a scheduled expiry of it. Every
   * path that ends the guard's relevance (the expected `Aborted`, a rejected
   * interrupt, a session reset/destroy) goes through here so no timer outlives
   * the state it would clear.
   */
  function clearPendingInterrupt(): void {
    pendingInterruptSession = null;
    if (pendingInterruptClearTimer !== null) {
      clearTimeout(pendingInterruptClearTimer);
      pendingInterruptClearTimer = null;
    }
  }

  /**
   * Start the suppression window for the guard currently armed. Overlapping
   * interrupt calls re-arm the same guard, so the previous expiry is dropped
   * here rather than left running: its callback would otherwise end a newer
   * call's window early.
   */
  function armPendingInterruptExpiry(): void {
    if (pendingInterruptClearTimer !== null) {
      clearTimeout(pendingInterruptClearTimer);
      pendingInterruptClearTimer = null;
    }
    pendingInterruptClearTimer = scheduleUnrefdTimer(
      clearPendingInterrupt,
      INTERRUPT_ABORT_SUPPRESSION_MS
    );
  }
  /**
   * Message ids already in local storage when a reconnect replay starts while
   * `/clear` is active. Those are live post-clear turns for this visit and
   * must survive purge; everything else in the replayed snapshot is dropped.
   * Null when the marker is not set (no purge) or survivors were not
   * snapshotted (should not purge blindly).
   */
  let postClearSurvivorIds: ReadonlySet<string> | null = null;
  /**
   * After Stop ACK we force the composer unlocked. Remote `session.canSend`
   * can stay false while `ownerConnectionId` is briefly null; state.subscribe
   * would then re-lock via updateCapabilityAtoms. Hold the unlock until the
   * live gate recovers (or the session switches).
   */
  let postInterruptUnlock = false;
  /**
   * After Stop ACK the turn can stay busy/retrying until the terminal status
   * arrives. Keep Stop disabled for that session until then so a second click
   * cannot issue a duplicate interrupt.
   */
  let interruptAwaitingIdleSession: CloudAgentSession | null = null;
  let stateUnsub: (() => void) | null = null;
  let metadataRecoveryCleanups: Array<() => void> = [];
  let cachedPageSubscriptionCleanup: (() => void) | null = null;
  let indicatorTimer: ReturnType<typeof setTimeout> | null = null;
  let childSessionHydrationGeneration = 0;
  let activeCloudSessionId: CloudAgentSessionId | null = null;
  const childSessionHydrationRequests = new Map<string, Promise<void>>();
  // Pagination state for `loadOlderMessages`. Reset on every switchSession.
  let olderMessagesCursor: string | null = null;
  // Monotonically increasing per-session generation; older-page results
  // whose captured `expectedGeneration` no longer matches are dropped.
  let loadOlderGeneration = 0;
  // In-flight older-page load, used to dedupe concurrent calls and to let
  // late callers await the same result.
  let olderMessagesInFlight: Promise<void> | null = null;
  // Once a non-retryable terminal failure lands, further older-page loads for
  // the active session stop until a trim rewind or a state clear resets this
  // latch.
  let olderMessagesTerminal: boolean = false;
  /**
   * Stack of loaded older pages, newest first. Each entry records the cursor
   * that was current before that page was fetched and the message ids the page
   * added. `trimRetainedHistory` pops from the end (oldest) to stay under
   * `RETAINED_MESSAGE_WINDOW`. The initial bounded page is never pushed here,
   * so the live tail always survives.
   */
  let retainedHistoryStack: Array<{ cursorBefore: string | null; messageIds: string[] }> = [];
  /**
   * Omitted-item count contributed by the initial bounded page that has been
   * applied for the active session (0 when none). The cached first-page replay
   * and the live `onInitialPageLoaded` page describe the same page, so the
   * second application replaces this contribution instead of adding to it
   * (older pages loaded in between still accumulate).
   */
  let initialPageOmittedItemCount = 0;
  /**
   * Last non-empty `mode` from a remote prompt send. Used as agent inheritance
   * fallback when `sessionConfigAtom.mode` is absent/`''`. Reset on switch/destroy.
   */
  let lastPromptMode: string | null = null;

  function markSending(messageId: string, sending: boolean): void {
    const current = store.get(sendingMessageIdsAtom);
    if (current.has(messageId) === sending) return;
    const next = new Set(current);
    if (sending) next.add(messageId);
    else next.delete(messageId);
    store.set(sendingMessageIdsAtom, next);
  }

  function setIndicator(ind: SessionStatusIndicator | null): void {
    if (indicatorTimer !== null) {
      clearTimeout(indicatorTimer);
      indicatorTimer = null;
    }
    store.set(statusIndicatorAtom, ind);
    if (ind?.type === 'info')
      indicatorTimer = setTimeout(() => {
        indicatorTimer = null;
        store.set(statusIndicatorAtom, null);
      }, 3000);
  }

  function hasWorkspaceStopRetry(): boolean {
    return store.get(statusIndicatorAtom)?.message === WORKSPACE_STOP_RETRY_MESSAGE;
  }

  function workspaceStopRetryApplies(previousStatus: AgentStatus): boolean {
    const status = store.get(agentStatusAtom);
    return (
      store.get(canInterruptAtom) &&
      status.type !== 'disconnected' &&
      !(status.type === 'error' && status !== previousStatus) &&
      !(status.type === 'interrupted' && previousStatus.type !== 'interrupted')
    );
  }

  function clearAllAtoms(preserveTranscript = false): void {
    if (!preserveTranscript) {
      store.set(sessionStorageAtom, null);
      storedMessageMemo.clear();
      store.set(rootSessionIdAtom, null);
      store.set(chatUIAtom, { shouldAutoScroll: true });
      // The composer's settings are session-scoped, so they leave with the
      // session. A retry that keeps the transcript is still the same session
      // and must keep them: the selection states what the next prompt sends.
      store.set(sessionConfigAtom, null);
      store.set(remoteModelOverrideAtom, null);
      store.set(cloudAgentModelOverrideAtom, null);
    }
    store.set(isStreamingAtom, false);
    store.set(isLoadingAtom, false);
    store.set(isRefreshingCachedTranscriptAtom, false);
    if (!preserveTranscript) store.set(cachedTranscriptSessionIdAtom, null);
    store.set(isReadOnlyAtom, false);
    store.set(supportsAttachmentsAtom, false);
    store.set(activeSessionTypeAtom, null);
    store.set(remoteModelStateAtom, EMPTY_REMOTE_MODEL_STATE);
    store.set(remoteCommandStateAtom, EMPTY_REMOTE_COMMAND_STATE);
    store.set(observedModelAtom, null);
    observedModelSource = null;
    setRemoteHistoryReplaying(true);
    postClearSurvivorIds = null;
    transcriptRows.reset();
    postInterruptUnlock = false;
    interruptAwaitingIdleSession = null;
    store.set(canSendAtom, false);
    store.set(canInterruptAtom, false);
    store.set(statusIndicatorAtom, null);
    store.set(errorAtom, null);
    store.set(failedHistoryKindAtom, null);
    store.set(questionAtom, null);
    store.set(sessionInfoAtom, null);
    store.set(sessionIdAtom, null);
    store.set(activityAtom, { type: 'connecting' });
    store.set(agentStatusAtom, { type: 'idle' });
    store.set(cloudStatusAtom, null);
    store.set(setupLogAtom, []);
    store.set(preparationAttemptsAtom, []);
    store.set(commitsAtom, []);
    store.set(sessionTypeAtom, null);
    store.set(activeQuestionAtom, null);
    store.set(permissionAtom, null);
    store.set(activePermissionAtom, null);
    store.set(pendingQuestionsAtom, []);
    store.set(backgroundActivityAtom, { status: 'inactive' });
    store.set(agentBoardAtom, { status: 'inactive' });
    store.set(pendingPermissionsAtom, []);
    store.set(unreadableQuestionsAtom, []);
    store.set(unreadablePermissionsAtom, []);
    store.set(suggestionAtom, null);
    store.set(activeSuggestionAtom, null);
    store.set(pendingMessagesAtom, new Map());
    store.set(sendingMessageIdsAtom, new Set<string>());
    store.set(failedPromptAtom, null);
    store.set(billingFailureAtom, null);
    store.set(deliveredFailedPromptAtom, null);
    store.set(fetchedSessionDataAtom, null);
    store.set(childSessionHydrationStatesAtom, new Map());
    store.set(childSessionErrorsAtom, new Map());
    store.set(childSessionStatusesAtom, new Map());
    store.set(availableCommandsAtom, []);
    store.set(availableCommandsCatalogStatusAtom, null);
    store.set(worktreeChangesRefreshAtom, null);
    store.set(workspaceArtifactsRefreshAtom, null);
    if (!preserveTranscript) {
      store.set(hasOlderMessagesAtom, false);
      store.set(olderMessagesOmittedItemCountAtom, 0);
      initialPageOmittedItemCount = 0;
      olderMessagesCursor = null;
      retainedHistoryStack = [];
    }
    store.set(isLoadingOlderMessagesAtom, false);
    store.set(olderMessagesErrorAtom, null);
    store.set(transcriptClearedAtom, false);
    loadOlderGeneration += 1;
    olderMessagesInFlight = null;
    lastPromptMode = null;
    olderMessagesTerminal = false;
    currentCapabilities = undefined;
    clearPendingInterrupt();
    activeCloudSessionId = null;
  }

  /**
   * Retires every per-child hydration outcome for the active root storage. A
   * session switch, `/clear` and destroy all drop the rows a child page was
   * built from, so all three invalidate it the same way: bump the generation so
   * an in-flight page fails its currency check and cannot replay pre-clear rows,
   * clear the request registry so the next open starts a fresh fetch instead of
   * joining the stale one, and empty both maps so every child sheet starts
   * empty and hydrates again.
   */
  function resetChildSessionHydration(): void {
    childSessionHydrationGeneration += 1;
    childSessionHydrationRequests.clear();
    store.set(childSessionHydrationStatesAtom, new Map());
    store.set(childSessionErrorsAtom, new Map());
    store.set(childSessionStatusesAtom, new Map());
  }

  function setChildSessionHydrationState(
    childSessionId: KiloSessionId,
    state: ChildSessionHydrationState
  ): void {
    const next = new Map(store.get(childSessionHydrationStatesAtom));
    next.set(childSessionId, state);
    store.set(childSessionHydrationStatesAtom, next);
  }

  /**
   * Drop a stored first-page hydration failure for a child session once a live
   * chat event for it arrives and the child has rows in storage. The rows are
   * the same proof `storeChildHydrationFailure` requires to keep the failure in
   * the first place, so the pair stays symmetric: a part-only event writes no
   * message row, and clearing on it would leave the sheet with nothing to
   * render, no error, and no retry path. Only an `error` is cleared: a `ready`
   * child has nothing to report, and an in-flight `loading` request owns its
   * own outcome.
   */
  function clearStaleChildSessionHydrationError(
    storage: SessionStorage,
    childSessionId: string
  ): void {
    const states = store.get(childSessionHydrationStatesAtom);
    if (states.get(childSessionId)?.status !== 'error') return;
    if (!childHasStoredMessages(storage, childSessionId)) return;
    const next = new Map(states);
    next.delete(childSessionId);
    store.set(childSessionHydrationStatesAtom, next);
  }

  /**
   * Whether the child already has messages in the active storage. A stored
   * child row is proof the session loaded — the same truth a live chat
   * event's clear relies on.
   */
  function childHasStoredMessages(storage: SessionStorage, childSessionId: string): boolean {
    for (const id of storage.getMessageIds()) {
      if (storage.getMessageInfo(id)?.sessionID === childSessionId) return true;
    }
    return false;
  }

  /**
   * Store a first-page hydration failure unless the child already streamed
   * rows into storage. The clear above only fires when an event arrives after
   * the failure, so a load settling after the last child event (the child
   * stops streaming) would store an error nothing clears, and the "could not
   * load" banner would reappear over a transcript the stream already
   * delivered. The rows are the truth: the entry (this request's `loading`)
   * is dropped, the next sheet open retries the load.
   */
  function storeChildHydrationFailure(
    storage: JotaiSessionStorage,
    childSessionId: KiloSessionId,
    failure: { kind: SessionSnapshotFailureKind | null; message: string }
  ): void {
    if (childHasStoredMessages(storage, childSessionId)) {
      const next = new Map(store.get(childSessionHydrationStatesAtom));
      next.delete(childSessionId);
      store.set(childSessionHydrationStatesAtom, next);
      return;
    }
    setChildSessionHydrationState(childSessionId, { status: 'error', ...failure });
  }

  function isCurrentChildSessionHydration(
    generation: number,
    rootSessionId: KiloSessionId,
    storage: JotaiSessionStorage
  ): boolean {
    return (
      generation === childSessionHydrationGeneration &&
      activeSessionId === rootSessionId &&
      store.get(sessionStorageAtom) === storage
    );
  }

  function replayMessagesIntoStorage(
    storage: SessionStorage,
    messages: SessionSnapshot['messages'],
    updateCursor?: number
  ): string[] {
    const chatProcessor = createChatProcessor(storage, {
      onToolAttachment: config.onToolAttachment,
      onFilePart: config.onFilePart,
    });
    const version: ChatEventVersion | undefined =
      activeCloudSessionId && updateCursor !== undefined
        ? { sourceId: activeCloudSessionId, cursor: updateCursor }
        : undefined;
    // Same boundary as the live sink in `session.ts`: a stored page reaches the
    // processor unvalidated, so one row it cannot apply must not take the rows
    // after it. Report the row and keep replaying the rest of the page.
    return runStorageBatch(storage, () =>
      replayStoredMessages(
        messages,
        event => {
          try {
            chatProcessor.process(event);
          } catch (error) {
            console.error(`[SessionManager] Failed to replay ${event.type}:`, error);
          }
        },
        version
      )
    );
  }

  /**
   * Replay a child page/snapshot's messages into the active storage through
   * the chat processor. Child pages must never go through `applyPage`: that
   * path drops any page whose `info.id` is not the root session id, and a
   * child page never carries the root id. The live session also reads the
   * page, so a child message that is still streaming continues after its
   * stored parts.
   */
  function replayChildMessages(
    storage: JotaiSessionStorage,
    messages: SessionSnapshot['messages'],
    updateCursor?: number
  ): void {
    currentSession?.observeProjected(messages);
    replayMessagesIntoStorage(storage, messages, updateCursor);
  }

  /**
   * Fetch one child-session page through the active session's source: the
   * Cloud Agent paged endpoint when the root is a cloud session, else the
   * root `fetchSnapshotPage`. A page the transcript contract cannot describe —
   * a schema failure or another child's page — comes back as the terminal
   * `invalid_data` outcome; only a transport failure throws, so each caller's
   * try/catch retries it.
   */
  async function fetchChildPage(args: {
    childSessionId: KiloSessionId;
    cloudSessionId: CloudAgentSessionId | null;
    cursor?: string;
  }): Promise<SessionSnapshotPageOutcome | SessionSnapshotFailure | null> {
    const { childSessionId, cloudSessionId, cursor } = args;
    if (cloudSessionId) {
      if (!config.fetchCloudSnapshotPage) {
        throw new Error('Cloud Agent workspace sessions require fetchCloudSnapshotPage');
      }
      const cloudPage = await config.fetchCloudSnapshotPage(
        cloudSessionId,
        cursor === undefined
          ? { kiloSessionId: childSessionId }
          : { kiloSessionId: childSessionId, cursor }
      );
      // A hook can report the typed failure itself instead of a page. Keep that
      // machine kind, so the caller classifies it from the kind and not from a
      // shape failure.
      if (isSessionSnapshotFailure(cloudPage)) return cloudPage;
      // A page the transcript contract cannot describe is terminal for this
      // child, matching the root transcript's older-page read: retrying
      // re-reads the same persisted page. The schema's transform can also
      // throw (a session-identity mismatch), and safeParse does not convert a
      // transform throw into a failure.
      let parsed: { success: true; data: CloudSessionSnapshotPage | null } | { success: false };
      try {
        parsed = cloudSessionMessagesPageSchema.safeParse(cloudPage);
      } catch {
        parsed = { success: false };
      }
      if (!parsed.success) return { kind: 'invalid_data' };
      const page = parsed.data;
      if (page?.kind === 'success' && page.info.id !== childSessionId) {
        return { kind: 'invalid_data' };
      }
      return page;
    }
    const fetchSnapshotPage = config.fetchSnapshotPage;
    if (!fetchSnapshotPage) return null;
    return fetchSnapshotPage(childSessionId, cursor === undefined ? {} : { cursor });
  }

  async function hydrateChildSession(childSessionId: KiloSessionId): Promise<void> {
    const existingState = store.get(childSessionHydrationStatesAtom).get(childSessionId);
    if (existingState?.status === 'ready') return;

    const inFlightRequest = childSessionHydrationRequests.get(childSessionId);
    if (inFlightRequest) {
      await inFlightRequest;
      return;
    }

    const storage = store.get(sessionStorageAtom);
    const rootSessionId = activeSessionId;
    if (!storage || !rootSessionId) return;

    const generation = childSessionHydrationGeneration;
    setChildSessionHydrationState(childSessionId, { status: 'loading' });

    const request = (async () => {
      try {
        if (activeCloudSessionId || config.fetchSnapshotPage) {
          let page: SessionSnapshotPageOutcome | SessionSnapshotFailure | null;
          if (activeCloudSessionId) {
            page = await fetchChildPage({
              childSessionId,
              cloudSessionId: activeCloudSessionId,
            });
          } else {
            page = await fetchChildPage({
              childSessionId,
              cloudSessionId: null,
            });
          }
          if (!isCurrentChildSessionHydration(generation, rootSessionId, storage)) return;

          // A null page (worker 404) or any typed failure on the first page is
          // a terminal hydration error for this child.
          if (page === null) {
            storeChildHydrationFailure(storage, childSessionId, {
              kind: null,
              message: CHILD_SESSION_NOT_FOUND_MESSAGE,
            });
            return;
          }
          if (page.kind !== 'success') {
            // The machine kind is the truth: it decides whether a surface
            // offers a Retry. The message is the canonical history copy for
            // every kind, so a retryable read no longer claims a generic
            // connection error.
            storeChildHydrationFailure(storage, childSessionId, {
              kind: page.kind,
              message: sessionSnapshotFailureMessage(page.kind).message,
            });
            return;
          }

          replayChildMessages(storage, page.messages, page.updateCursor);
          setChildSessionHydrationState(childSessionId, {
            status: 'ready',
            cursor: page.nextCursor,
            hasOlder: page.nextCursor !== null,
            isLoadingOlder: false,
            olderError: null,
            omittedItemCount: page.omittedItemCount,
          });
          return;
        }

        // Legacy fallback: full snapshot, no pagination state.
        if (!config.fetchSnapshot) {
          if (!isCurrentChildSessionHydration(generation, rootSessionId, storage)) return;
          storeChildHydrationFailure(storage, childSessionId, {
            kind: null,
            message: 'Session snapshot fetching is not configured',
          });
          return;
        }
        const snapshot = await config.fetchSnapshot(childSessionId);
        if (!isCurrentChildSessionHydration(generation, rootSessionId, storage)) return;

        replayChildMessages(storage, snapshot.messages);
        setChildSessionHydrationState(childSessionId, {
          status: 'ready',
          cursor: null,
          hasOlder: false,
          isLoadingOlder: false,
          olderError: null,
          omittedItemCount: 0,
        });
      } catch (err) {
        if (!isCurrentChildSessionHydration(generation, rootSessionId, storage)) return;
        storeChildHydrationFailure(storage, childSessionId, {
          kind: null,
          message: formatError(err),
        });
      }
    })();

    childSessionHydrationRequests.set(childSessionId, request);
    try {
      await request;
    } finally {
      if (childSessionHydrationRequests.get(childSessionId) === request) {
        childSessionHydrationRequests.delete(childSessionId);
      }
    }
  }

  async function loadOlderChildMessages(childSessionId: KiloSessionId): Promise<void> {
    const cloudSessionId = activeCloudSessionId;
    if (!cloudSessionId && !config.fetchSnapshotPage) return;

    const state = store.get(childSessionHydrationStatesAtom).get(childSessionId);
    if (!state || state.status !== 'ready') return;
    // A terminal older-page outcome clears the cursor and `hasOlder`, so a
    // later call is a no-op instead of refetching a page already known to be
    // unavailable. Like the root transcript's terminal latch, it holds until
    // the next switchSession resets the per-child state.
    if (state.cursor === null || !state.hasOlder) return;
    if (state.isLoadingOlder) return;

    const storage = store.get(sessionStorageAtom);
    const rootSessionId = activeSessionId;
    if (!storage || !rootSessionId) return;

    const generation = childSessionHydrationGeneration;
    const cursor = state.cursor;

    setChildSessionHydrationState(childSessionId, { ...state, isLoadingOlder: true });

    let outcome: SessionSnapshotPageOutcome | SessionSnapshotFailure | null;
    try {
      outcome = await fetchChildPage({
        childSessionId,
        cloudSessionId,
        cursor,
      });
    } catch (_err) {
      // Network/transport-level failure maps to a retryable older error. The
      // cursor is preserved so a retry continues from here.
      if (!isCurrentChildSessionHydration(generation, rootSessionId, storage)) return;
      const current = store.get(childSessionHydrationStatesAtom).get(childSessionId);
      if (!current || current.status !== 'ready') return;
      setChildSessionHydrationState(childSessionId, {
        ...current,
        isLoadingOlder: false,
        olderError: { kind: 'retryable' },
      });
      return;
    }
    if (!isCurrentChildSessionHydration(generation, rootSessionId, storage)) return;

    const current = store.get(childSessionHydrationStatesAtom).get(childSessionId);
    if (!current || current.status !== 'ready') return;

    if (outcome === null) {
      // Access-not-found (worker 404): terminal for this child. Clearing the
      // cursor alongside `hasOlder` keeps the state the guard reads honest.
      setChildSessionHydrationState(childSessionId, {
        ...current,
        cursor: null,
        isLoadingOlder: false,
        hasOlder: false,
        olderError: { kind: 'invalid_data' },
      });
      return;
    }

    if (outcome.kind === 'success') {
      // The replay isolates a row it cannot apply; a page it cannot iterate at
      // all still throws. Keep the cursor and report a retryable older error so
      // the sheet shows its retry instead of a loader that never ends.
      try {
        replayChildMessages(storage, outcome.messages, outcome.updateCursor);
      } catch (error) {
        if (!isCurrentChildSessionHydration(generation, rootSessionId, storage)) return;
        console.error(
          `[SessionManager] Failed to apply an older child page for ${childSessionId}:`,
          error
        );
        const latest = store.get(childSessionHydrationStatesAtom).get(childSessionId);
        if (!latest || latest.status !== 'ready') return;
        setChildSessionHydrationState(childSessionId, {
          ...latest,
          isLoadingOlder: false,
          olderError: { kind: 'retryable' },
        });
        return;
      }
      setChildSessionHydrationState(childSessionId, {
        ...current,
        cursor: outcome.nextCursor,
        hasOlder: outcome.nextCursor !== null,
        isLoadingOlder: false,
        olderError: null,
        omittedItemCount: current.omittedItemCount + outcome.omittedItemCount,
      });
      return;
    }

    // Typed failure. A later-page failure only writes `olderError`; it never
    // changes the hydration status (a first-page failure is handled by
    // `hydrateChildSession`). `retryable_failure` keeps the cursor so a retry
    // continues from the same page. `invalid_data` and `too_large` are
    // terminal for this child: clear the cursor and `hasOlder` so a later call
    // is a no-op until the next switchSession resets the per-child state.
    if (outcome.kind === 'retryable_failure') {
      setChildSessionHydrationState(childSessionId, {
        ...current,
        isLoadingOlder: false,
        olderError: { kind: 'retryable' },
      });
      return;
    }
    setChildSessionHydrationState(childSessionId, {
      ...current,
      cursor: null,
      hasOlder: false,
      isLoadingOlder: false,
      olderError: { kind: outcome.kind },
    });
  }

  function updateCapabilityAtoms(session: CloudAgentSession): void {
    const cloudReady = isCloudReady(store.get(cloudStatusAtom), activeSessionType);
    const liveCanSend = activeSessionType !== 'read-only' && session.canSend && cloudReady;
    if (postInterruptUnlock) {
      if (liveCanSend) {
        postInterruptUnlock = false;
        store.set(canSendAtom, true);
      } else {
        // Keep composer editable while the remote owner reconverges.
        // Latch is never armed for read-only sessions.
        store.set(canSendAtom, cloudReady);
      }
    } else {
      store.set(canSendAtom, liveCanSend);
    }
    store.set(canInterruptAtom, session.canInterrupt && interruptAwaitingIdleSession !== session);
  }

  /**
   * Optimistic CLI-capability gate. A capability the CLI has not reported yet
   * (`undefined` — older CLI, mid-reconnect, or a `sessions.list` row without
   * the field) reports supported, so a feature gated on CLI support does not
   * disappear until the CLI explicitly denies it. Only an explicit `false`
   * from the most recent `sessions.heartbeat` / `sessions.list` payload
   * downgrades the gate. Read-only sessions never reach this helper: the
   * caller keeps them unsupported.
   */
  function cliCapabilitySupported(value: boolean | undefined): boolean {
    return value !== false;
  }

  /**
   * Recompute the `supportsAttachments` gate for the active session. Called
   * on every `onResolved` (initial resolution) AND every
   * `onCliCapabilitiesReported` (heartbeat upgrade/downgrade/reconnect/
   * absent) so the UI gate tracks the CLI's most recent advertisement — the
   * downgrade lands as soon as an explicit negative is reported.
   *
   * Rules:
   *  - `cloud-agent`: always supports attachments (S3a is a no-op for
   *    cloud-agent sessions, but cloud-agent attachments flow through
   *    the existing `attachments` field, not the new `attachmentParts`).
   *  - `remote`: optimistic for a consumer that declared it can deliver
   *    remote attachment parts (`supportsRemoteAttachmentParts`). While the
   *    CLI has not advertised the capability the gate reports supported; only
   *    an explicit `capabilities.attachments === false` in its most recent
   *    heartbeat or `sessions.list` downgrades it. A consumer without that
   *    path (web) never reports a remote session supported: it knows only the
   *    cloud-only `attachments` field, whose send this manager rejects.
   *  - `read-only`: never supports attachments.
   */
  function recomputeSupportsAttachments(sessionType: ActiveSessionType | null): void {
    let supports: boolean;
    if (sessionType === 'cloud-agent') {
      supports = true;
    } else if (sessionType === 'remote') {
      supports =
        config.supportsRemoteAttachmentParts === true &&
        cliCapabilitySupported(currentCapabilities?.attachments);
    } else {
      supports = false;
    }
    store.set(supportsAttachmentsAtom, supports);
  }

  function updateObservedModel(model: ModelSelection, source: ObservedModelSource): void {
    observedModelSource = source;
    // Only churn the atom when the selection actually changes: the incoming
    // object is freshly built on every message.updated, so a reference check
    // never holds and would needlessly rebuild the whole model-options list.
    if (!modelSelectionsEqual(store.get(observedModelAtom), model)) {
      store.set(observedModelAtom, model);
    }
  }

  // A web-picked override should stop applying once we see live proof the
  // CLI actually ran a message on a different model or variant — otherwise
  // the picker gets stuck showing a choice that's no longer what's being
  // sent, and `send()` keeps re-applying a stale variant. Gated on
  // `remoteHistoryReplaying` so a reconnect's replayed history (which can
  // predate the override) can't wipe a selection that just hasn't been used
  // yet.
  function clearOverrideIfDiverged(model: ModelSelection): void {
    if (remoteHistoryReplaying) return;
    const override = store.get(remoteModelOverrideAtom);
    if (override && !modelSelectionsEqual(override.selection, model)) {
      store.set(remoteModelOverrideAtom, null);
    }
  }

  /**
   * Drops the composer's pick when the catalog the owner reports does not
   * offer it, and strips a variant that catalog no longer lists.
   */
  function validateRemoteModelOverride(state: RemoteModelState): void {
    const override = store.get(remoteModelOverrideAtom);
    if (!override) return;
    const sourceMatchesProtocol =
      (state.protocol === 'v1' && override.source === 'cli-catalog') ||
      (state.protocol === 'legacy' && override.source === 'legacy-gateway');
    const provider = state.catalog?.providers.find(
      item => item.id === override.selection.model.providerID
    );
    const catalogModel = provider?.models.find(
      item => item.id === override.selection.model.modelID
    );
    const modelMatchesProtocol =
      state.protocol === 'v1'
        ? catalogModel !== undefined
        : state.protocol === 'legacy' && override.selection.model.providerID === 'kilo';
    if (!sourceMatchesProtocol || !modelMatchesProtocol) {
      store.set(remoteModelOverrideAtom, null);
      return;
    }
    if (
      override.source === 'cli-catalog' &&
      override.selection.variant &&
      catalogModel &&
      !catalogModel.variants.includes(override.selection.variant)
    ) {
      store.set(remoteModelOverrideAtom, {
        source: 'cli-catalog',
        selection: { model: override.selection.model },
      });
    }
  }

  function handleRemoteModelStateChange(state: RemoteModelState): void {
    const previousOwnerConnectionId = store.get(remoteModelStateAtom).ownerConnectionId;
    store.set(remoteModelStateAtom, state);

    // An owner that replaces another did not produce what this manager holds
    // from the one it replaced — the composer's pick, a model observed from a
    // message it ran, or the session metadata it wrote — so all of it goes,
    // and the new owner's catalog currentModel becomes the observation below.
    // An owner attaching where none was known is not a replacement: a retried
    // open keeps the transcript and publishes no owner until its CLI is
    // rediscovered, so the pick that outlived the retry belongs to this same
    // session.
    if (
      previousOwnerConnectionId !== null &&
      previousOwnerConnectionId !== state.ownerConnectionId
    ) {
      store.set(remoteModelOverrideAtom, null);
      observedModelSource = null;
      store.set(observedModelAtom, null);
    }
    // An owner that has not reported a protocol yet cannot judge the pick: it
    // is still loading its catalog, and dropping the pick there would discard
    // one this same session just kept.
    if (state.protocol !== 'unknown') validateRemoteModelOverride(state);
    if (
      (observedModelSource === null || observedModelSource === 'catalog') &&
      state.catalog?.currentModel
    ) {
      updateObservedModel(state.catalog.currentModel, 'catalog');
    }
  }

  function subscribeToServiceState(
    session: CloudAgentSession,
    opts?: { onFirstActivity?: () => void }
  ): void {
    let firstActivityFired = false;
    let prevAct = '';
    let prevRetry: Extract<SessionActivity, { type: 'retrying' }> | null = null;
    let retryIndicator: SessionStatusIndicator | null = null;
    let prevSk = '';
    let prevCsk = '';
    let prevCloudStatusHadIndicator = false;
    const sKey = (s: AgentStatus) =>
      s.type === 'autocommit'
        ? `${s.type}:${s.step}:${s.commitHash ?? ''}`
        : s.type === 'scheduled'
          ? `${s.type}:${s.scheduledAt ?? ''}`
          : s.type === 'disconnected'
            ? s.reconnecting === true
              ? 'disconnected:reconnecting'
              : 'disconnected:terminal'
            : s.type;
    const csKey = (cs: CloudStatus | null) =>
      cs === null
        ? ''
        : cs.type === 'preparing' || cs.type === 'finalizing'
          ? `${cs.type}:${cs.step ?? ''}:${cs.message ?? ''}`
          : cs.type;

    stateUnsub = session.state.subscribe(() => {
      const act = session.state.getActivity();
      const st = session.state.getStatus();
      const cs = session.state.getCloudStatus();
      const previousStatus = store.get(agentStatusAtom);
      store.set(activityAtom, act);
      if (!firstActivityFired && act.type !== 'connecting') {
        firstActivityFired = true;
        opts?.onFirstActivity?.();
      }
      store.set(agentStatusAtom, st);
      store.set(cloudStatusAtom, cs);
      store.set(setupLogAtom, session.state.getSetupLog());
      transcriptRows.applyLive(session.state.getPreparationAttempts(), session.state.getCommits());
      store.set(isStreamingAtom, act.type === 'busy');
      store.set(questionAtom, session.state.getQuestion());
      store.set(permissionAtom, session.state.getPermission());
      const nextUnreadableQuestions = session.state.getUnreadableQuestions();
      if (!sameRequestIds(store.get(unreadableQuestionsAtom), nextUnreadableQuestions)) {
        store.set(unreadableQuestionsAtom, nextUnreadableQuestions);
      }
      const nextUnreadablePermissions = session.state.getUnreadablePermissions();
      if (!sameRequestIds(store.get(unreadablePermissionsAtom), nextUnreadablePermissions)) {
        store.set(unreadablePermissionsAtom, nextUnreadablePermissions);
      }
      store.set(suggestionAtom, session.state.getSuggestion());
      store.set(sessionInfoAtom, session.state.getSessionInfo());
      const nextPendingMessages = session.state.getPendingMessages();
      if (!pendingDeliveryStatesEqual(store.get(pendingMessagesAtom), nextPendingMessages)) {
        store.set(pendingMessagesAtom, new Map(nextPendingMessages));
      }

      // Disconnect clears the interrupt unlock latch so normal
      // (!session.canSend) semantics take over for unresolved/null sessions.
      if (st.type === 'disconnected') {
        postInterruptUnlock = false;
      }
      if (
        interruptAwaitingIdleSession === session &&
        (st.type === 'disconnected' || (act.type !== 'busy' && act.type !== 'retrying'))
      ) {
        interruptAwaitingIdleSession = null;
      }

      // Only update read-only state after the transport has been resolved.
      // During the 'connecting' phase the transport is null so canSend is
      // always false, which would briefly flash a "read-only" banner.
      if (act.type !== 'connecting') {
        if (postInterruptUnlock && activeSessionType !== 'read-only') {
          store.set(isReadOnlyAtom, false);
        } else {
          store.set(
            isReadOnlyAtom,
            activeSessionType === null ? !session.canSend : activeSessionType === 'read-only'
          );
        }
      }
      updateCapabilityAtoms(session);

      const stopRetryActive = hasWorkspaceStopRetry();
      const runtimeError =
        stopRetryActive && st.type === 'error' && st !== previousStatus
          ? indicatorForStatus(st)
          : null;
      const preserveStopRetry =
        stopRetryActive && runtimeError === null && workspaceStopRetryApplies(previousStatus);
      if (stopRetryActive && !preserveStopRetry) {
        setIndicator(runtimeError);
        prevSk = '';
        prevCsk = '';
      }
      const setLiveIndicator = (indicator: SessionStatusIndicator | null) => {
        if (!preserveStopRetry && runtimeError === null) setIndicator(indicator);
      };

      if (previousStatus.type === 'disconnected' && st.type !== 'disconnected') {
        store.set(errorAtom, null);
        store.set(failedHistoryKindAtom, null);
        setLiveIndicator(null);
      }

      if (
        act.type !== prevAct ||
        (act.type === 'retrying' &&
          (act.attempt !== prevRetry?.attempt || act.message !== prevRetry?.message))
      ) {
        if (act.type === 'busy') {
          setLiveIndicator(null);
        } else if (act.type === 'retrying') {
          retryIndicator = {
            type: 'warning',
            message: `Retrying… ${act.message}`,
            timestamp: Date.now(),
          };
          setLiveIndicator(retryIndicator);
        } else if (act.type === 'idle') {
          // Only replace our own retry warning; a newer error/cloud indicator stays.
          if (retryIndicator !== null && store.get(statusIndicatorAtom) === retryIndicator) {
            const cloudInd = cs && cs.type !== 'ready' ? indicatorForCloudStatus(cs) : null;
            setLiveIndicator(cloudInd ?? indicatorForStatus(st));
          }
          config.onComplete?.();
        }
        prevAct = act.type;
        prevRetry = act.type === 'retrying' ? act : null;
        if (act.type !== 'retrying') retryIndicator = null;
      }

      // Cloud status takes priority over agent status when active
      const csk = csKey(cs);
      if (cs && cs.type !== 'ready') {
        if (csk !== prevCsk) {
          const cloudInd = indicatorForCloudStatus(cs);
          if (cloudInd) {
            setLiveIndicator(cloudInd);
            prevCloudStatusHadIndicator = true;
          }
          prevCsk = csk;
        }
      } else {
        const shouldClearCloudIndicator = prevCloudStatusHadIndicator;
        if (csk !== prevCsk) prevCsk = csk;
        prevCloudStatusHadIndicator = false;
        const sk = sKey(st);
        if (sk !== prevSk || shouldClearCloudIndicator) {
          const ind = indicatorForStatus(st);
          if (
            ind !== null ||
            shouldClearCloudIndicator ||
            (st.type === 'idle' &&
              (previousStatus.type === 'error' ||
                previousStatus.type === 'interrupted' ||
                (previousStatus.type === 'autocommit' && previousStatus.step === 'started')))
          ) {
            setLiveIndicator(ind);
          }
          prevSk = sk;
        }
      }
    });
  }

  // Replay a `SessionSnapshotPageOutcome` into the active storage. Writes the
  // older-messages cursor, the `hasOlderMessagesAtom` / omitted-count atoms and
  // clears `olderMessagesErrorAtom` itself. Returns the ids of the rows the
  // replay stored, or `null` when the page was not applied (a stale caller, a
  // non-success outcome, or a page that does not belong to this session). The
  // caller uses the returned ids for its own bookkeeping: the retained-history
  // stack, and an applied check for the initial page. Generation-aware: a stale
  // caller's result is discarded silently. Used by both `switchSession` (initial
  // page) and `loadOlderMessages` (subsequent pages).
  //
  // `initialPage` marks a replay of the first page. The cached first-page
  // replay and the live `onInitialPageLoaded` page are both the first page, so
  // the later one replaces the earlier one's omitted-item contribution instead
  // of adding to it; older pages keep accumulating on top.
  function applyPage(
    outcome: SessionSnapshotPageOutcome,
    expectedGeneration: number,
    initialPage = false
  ): string[] | null {
    if (expectedGeneration !== loadOlderGeneration) return null;
    if (outcome.kind !== 'success') return null;

    // Defense-in-depth: a stale or mismatched page must not overwrite the
    // active session's messages or cursor. This catches races where a
    // fetchSnapshotPage result arrives after switchSession has retargeted the
    // manager to a different session.
    if (
      activeSessionId === null ||
      outcome.info.id !== (activeCloudSessionId ? store.get(rootSessionIdAtom) : activeSessionId)
    )
      return null;

    const storage = store.get(sessionStorageAtom);
    if (!storage) return null;

    const storedMessageIds = replayMessagesIntoStorage(
      storage,
      outcome.messages,
      outcome.updateCursor
    );

    if (activeCloudSessionId && outcome.totalCostMicrodollars !== undefined) {
      const data = store.get(fetchedSessionDataAtom);
      if (data) {
        store.set(fetchedSessionDataAtom, {
          ...data,
          totalCostMicrodollars: outcome.totalCostMicrodollars,
        });
      }
    }

    olderMessagesCursor = outcome.nextCursor;
    store.set(hasOlderMessagesAtom, outcome.nextCursor !== null);
    const omittedItemCount =
      store.get(olderMessagesOmittedItemCountAtom) + outcome.omittedItemCount;
    store.set(
      olderMessagesOmittedItemCountAtom,
      initialPage ? omittedItemCount - initialPageOmittedItemCount : omittedItemCount
    );
    if (initialPage) {
      initialPageOmittedItemCount = outcome.omittedItemCount;
    }
    store.set(olderMessagesErrorAtom, null);
    return storedMessageIds;
  }

  async function loadOlderMessages(): Promise<void> {
    // Terminal failures block any further backend hits until a trim rewind or a
    // state clear resets `olderMessagesTerminal`.
    if (olderMessagesTerminal) return;
    // `/clear` keeps the local view empty for this visit — do not page history back in.
    if (store.get(transcriptClearedAtom)) return;
    if (olderMessagesCursor === null) return;
    // Dedupe: if a load is already in flight, every caller awaits the
    // same result instead of starting a parallel backend request.
    if (olderMessagesInFlight) return olderMessagesInFlight;

    const kiloSessionId = activeSessionId;
    if (!kiloSessionId) return;
    const cloudSessionId = activeCloudSessionId;
    if (!cloudSessionId && !config.fetchSnapshotPage) return;
    const fetchSnapshotPage = config.fetchSnapshotPage;

    const cursor = olderMessagesCursor;
    const expectedGeneration = loadOlderGeneration;

    const loadPromise = (async (): Promise<void> => {
      store.set(isLoadingOlderMessagesAtom, true);
      try {
        let outcome: SessionSnapshotPageOutcome | null = null;
        let cloudPage: unknown;
        let cloudRead = false;
        try {
          if (cloudSessionId) {
            if (!config.fetchCloudSnapshotPage) {
              throw new Error('Cloud Agent workspace sessions require fetchCloudSnapshotPage');
            }
            cloudPage = await config.fetchCloudSnapshotPage(cloudSessionId, { cursor });
            cloudRead = true;
          } else if (fetchSnapshotPage) {
            outcome = await fetchSnapshotPage(kiloSessionId, { cursor });
          } else {
            return;
          }
        } catch {
          // Network/transport-level failures map to a retryable outcome so
          // the UI exposes a Retry CTA. The cursor is preserved.
          if (expectedGeneration !== loadOlderGeneration) return;
          store.set(olderMessagesErrorAtom, { kind: 'retryable' });
          return;
        }
        if (cloudRead) {
          // A page that fails the schema is terminal, matching the transport's
          // snapshot read: retrying re-reads the same persisted page. The
          // schema's transform can also throw (a session-identity mismatch),
          // and safeParse does not convert a transform throw into a failure.
          let parsed: { success: true; data: CloudSessionSnapshotPage | null } | { success: false };
          try {
            parsed = cloudSessionMessagesPageSchema.safeParse(cloudPage);
          } catch {
            parsed = { success: false };
          }
          outcome = parsed.success ? parsed.data : { kind: 'invalid_data' };
        }
        if (expectedGeneration !== loadOlderGeneration) return;

        if (outcome === null) {
          // Access-not-found (worker 404). Treat as terminal; the session
          // is no longer readable.
          olderMessagesTerminal = true;
          store.set(olderMessagesErrorAtom, { kind: 'invalid_data' });
          store.set(hasOlderMessagesAtom, false);
          return;
        }

        if (outcome.kind === 'success') {
          // `applyPage` returns the ids of the rows it stored, and it is the
          // last thing here that can fail: a throw leaves the cursor where it
          // was, so Retry loads this same page. Naming the rows from the page
          // instead would also read the rows the replay skipped.
          try {
            const storedMessageIds = applyPage(outcome, expectedGeneration);
            if (storedMessageIds) {
              retainedHistoryStack.push({ cursorBefore: cursor, messageIds: storedMessageIds });
            }
          } catch (error) {
            if (expectedGeneration !== loadOlderGeneration) return;
            console.error('[SessionManager] Failed to apply an older page:', error);
            store.set(olderMessagesErrorAtom, { kind: 'retryable' });
          }
          return;
        }

        if (outcome.kind === 'retryable_failure') {
          store.set(olderMessagesErrorAtom, { kind: 'retryable' });
          // Keep the cursor so a subsequent retry continues from here.
          return;
        }

        // `invalid_data` and `too_large` are non-retryable terminal states:
        // don't auto-hide the older loader (the user may want to see the
        // banner), and don't accept further loads for this session.
        olderMessagesTerminal = true;
        store.set(olderMessagesErrorAtom, { kind: outcome.kind });
        store.set(hasOlderMessagesAtom, false);
      } finally {
        // Reset the loader on every outcome: a latched flag would refuse every
        // later load and leave the spinner that never ends. A session switch
        // or `/clear` owns the atom once the generation has moved on; it
        // already cleared the flag for the session that is now active.
        if (expectedGeneration === loadOlderGeneration) {
          store.set(isLoadingOlderMessagesAtom, false);
        }
      }
    })();

    olderMessagesInFlight = loadPromise;
    try {
      await loadPromise;
    } finally {
      if (olderMessagesInFlight === loadPromise) {
        olderMessagesInFlight = null;
      }
    }
  }

  function countRootTranscriptMessages(
    storage: JotaiSessionStorage,
    rootSessionId: string | null
  ): number {
    let count = 0;
    for (const id of storage.getMessageIds()) {
      const info = storage.getMessageInfo(id);
      if (!info) continue;
      if (rootSessionId !== null && info.sessionID !== rootSessionId) continue;
      count += 1;
    }
    return count;
  }

  function trimRetainedHistory(): void {
    const storage = store.get(sessionStorageAtom);
    if (!storage) return;
    const rootSessionId = store.get(rootSessionIdAtom);
    let rootCount = countRootTranscriptMessages(storage, rootSessionId);
    if (rootCount <= RETAINED_MESSAGE_WINDOW || retainedHistoryStack.length === 0) return;
    let trimmedAny = false;
    let resumeCursor: string | null = null;
    runStorageBatch(storage, () => {
      while (rootCount > RETAINED_MESSAGE_WINDOW && retainedHistoryStack.length > 0) {
        const entry = retainedHistoryStack.pop();
        if (!entry) break;
        trimmedAny = true;
        resumeCursor = entry.cursorBefore;
        for (const id of entry.messageIds) {
          const info = storage.getMessageInfo(id);
          storage.deleteMessage(id);
          if (info && (rootSessionId === null || info.sessionID === rootSessionId)) {
            rootCount -= 1;
          }
        }
      }
    });
    if (trimmedAny) {
      olderMessagesCursor = resumeCursor;
      // The rewind restores a page boundary the backend already served — only
      // a successful page is ever pushed onto the stack — so a terminal latch
      // recorded by a later page no longer describes this cursor. Clear the
      // latch and its banner with the rewind, or `loadOlderMessages` returns at
      // its first guard while `hasOlderMessages` advertises more history.
      if (olderMessagesTerminal) {
        olderMessagesTerminal = false;
        store.set(olderMessagesErrorAtom, null);
      }
      store.set(hasOlderMessagesAtom, olderMessagesCursor !== null);
    }
  }

  /**
   * The in-memory resolution record for one session, created on demand. The
   * record outlives a switch so a retry recorded while another session was
   * active — `clearFailedMessage` with an `ownerSessionId` that is not the
   * active one — still suppresses the replayed failure when the user switches
   * back, even before (or without) the durable write landing. Bounded to the
   * most recently used sessions; the active session is never evicted, because
   * its live session predicate reads this exact set.
   */
  function resolvedFailuresForSession(kiloSessionId: KiloSessionId): Set<string> {
    const existing = resolvedDeliveryFailuresBySession.get(kiloSessionId);
    if (existing) {
      // Refresh insertion order so recently touched sessions survive eviction.
      resolvedDeliveryFailuresBySession.delete(kiloSessionId);
      resolvedDeliveryFailuresBySession.set(kiloSessionId, existing);
      return existing;
    }
    const created = new Set<string>();
    setBoundedKeeping(
      resolvedDeliveryFailuresBySession,
      kiloSessionId,
      created,
      RESOLVED_DELIVERY_MEMORY_MAX_SESSIONS,
      activeSessionId
    );
    return created;
  }

  /**
   * Bump the in-flight projection only for the session that owns the change:
   * the atom projects the active session, so another session's record changes
   * nothing a reader can see (the switch back re-derives it).
   */
  function bumpSupersededInFlight(ownerSessionId: KiloSessionId): void {
    if (ownerSessionId !== activeSessionId) {
      return;
    }
    store.set(supersededInFlightRevisionAtom, store.get(supersededInFlightRevisionAtom) + 1);
  }

  function markMessageSuperseded(messageId: string, ownerSessionId: KiloSessionId): void {
    const existing = supersededInFlightBySession.get(ownerSessionId);
    if (existing === undefined) {
      supersededInFlightBySession.set(ownerSessionId, new Set([messageId]));
      bumpSupersededInFlight(ownerSessionId);
      return;
    }
    if (existing.has(messageId)) {
      return;
    }
    existing.add(messageId);
    bumpSupersededInFlight(ownerSessionId);
  }

  function unmarkMessageSuperseded(messageId: string, ownerSessionId: KiloSessionId): void {
    const existing = supersededInFlightBySession.get(ownerSessionId);
    if (existing === undefined || !existing.delete(messageId)) {
      return;
    }
    if (existing.size === 0) {
      supersededInFlightBySession.delete(ownerSessionId);
    }
    bumpSupersededInFlight(ownerSessionId);
  }

  /**
   * Remember a prompt a failed send could not deliver, and the message id it
   * was sent under, for the session that sent it (see
   * `failedPromptBySession`). Refreshes insertion order so the most recently
   * touched sessions survive eviction.
   */
  function recordFailedPrompt(
    kiloSessionId: KiloSessionId,
    messageText: string,
    messageId: string
  ): void {
    setBoundedKeeping(
      failedPromptBySession,
      kiloSessionId,
      { text: messageText, messageId },
      FAILED_PROMPT_MEMORY_MAX_SESSIONS,
      activeSessionId
    );
  }

  /**
   * Sends whose outcome the transport could not confirm, keyed by the session
   * that sent them: the transport reported an error, but the server may have
   * accepted the message before the response was lost. The row for that message
   * id then arrives later — a live update, or a later open's page — and the text
   * the caller restored is a duplicate of the message that did arrive (see
   * `settleDeliveredFailedPrompt`).
   *
   * The value is the prompt text, so a confirmation that arrives after this
   * manager was destroyed can still retire its durable entry.
   */
  const pendingConfirmationBySession = new Map<KiloSessionId, Map<string, string>>();
  const commandReceiptsAwaitingResponse = new Map<string, { acknowledged: boolean }>();

  /** Re-inserts the session's record last, so the oldest session is evicted first. */
  function boundedPendingConfirmationInsert(
    kiloSessionId: KiloSessionId,
    pending: Map<string, string>
  ): void {
    setBoundedKeeping(
      pendingConfirmationBySession,
      kiloSessionId,
      pending,
      PENDING_CONFIRMATION_MAX_SESSIONS,
      activeSessionId
    );
  }

  /**
   * Remember a failed send whose outcome is unknown, under the session that
   * sent it (see `pendingConfirmationBySession`), and persist
   * it so an open after this route is gone still settles it.
   */
  function rememberPendingConfirmation(
    kiloSessionId: KiloSessionId,
    messageId: string,
    text: string
  ): void {
    const pending = pendingConfirmationBySession.get(kiloSessionId) ?? new Map<string, string>();
    pending.set(messageId, text);
    boundedPendingConfirmationInsert(kiloSessionId, pending);
    config.persistPendingSendConfirmation?.(kiloSessionId, messageId, text);
  }

  /**
   * A server row or command receipt confirms an unknown-outcome send. Kilo v2
   * commands can use another native id, so their delivery receipts must also retire
   * the restored draft. Only the active session publishes its composer state.
   */
  function settlePendingSendConfirmation(kiloSessionId: KiloSessionId, messageId: string): void {
    const pending = pendingConfirmationBySession.get(kiloSessionId);
    const text = pending?.get(messageId);
    if (text === undefined || pending === undefined) return;
    pending.delete(messageId);
    if (pending.size === 0) pendingConfirmationBySession.delete(kiloSessionId);
    config.clearPendingSendConfirmation?.(kiloSessionId, messageId);
    const failed = failedPromptBySession.get(kiloSessionId);
    const ownsFailure = failed?.messageId === messageId;
    if (ownsFailure) failedPromptBySession.delete(kiloSessionId);
    if (activeSessionId !== kiloSessionId) return;
    if (ownsFailure) {
      store.set(failedPromptAtom, null);
      store.set(billingFailureAtom, null);
    }
    deliveredFailedPromptSequence += 1;
    store.set(deliveredFailedPromptAtom, {
      messageId,
      text,
      sequence: deliveredFailedPromptSequence,
    });
  }

  function settleDeliveredFailedPrompt(kiloSessionId: KiloSessionId): void {
    const pending = pendingConfirmationBySession.get(kiloSessionId);
    const storage = store.get(sessionStorageAtom);
    if (pending === undefined || storage === null) return;
    for (const messageId of pending.keys()) {
      if (storage.getMessageInfo(messageId)?.role === 'user') {
        settlePendingSendConfirmation(kiloSessionId, messageId);
      }
    }
  }

  /**
   * Whether this NOT_FOUND belongs to a session the consumer just created and
   * whose row may still be on its way. Consumes one retry of the budget.
   */
  function takeSpawnedRetry(kiloSessionId: KiloSessionId): boolean {
    const options = config.spawnedSessionOpen;
    const spawned = spawnedSessions.get(kiloSessionId);
    if (options === undefined || spawned === undefined) return false;
    if (Date.now() - spawned.spawnedAt > options.graceMs) {
      spawnedSessions.delete(kiloSessionId);
      return false;
    }
    const maxAttempts = options.maxAttempts ?? DEFAULT_SPAWNED_MAX_ATTEMPTS;
    if (spawned.attempts >= maxAttempts) {
      spawnedSessions.delete(kiloSessionId);
      return false;
    }
    spawned.attempts += 1;
    return true;
  }

  /**
   * Cancel a scheduled spawned retry. The handle must not outlive the open it
   * belongs to: a fired retry re-opens the session by id, which would replace a
   * session that has since opened or been reported unavailable.
   */
  function clearSpawnedRetry(kiloSessionId: KiloSessionId): void {
    const timer = spawnedRetryTimers.get(kiloSessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    spawnedRetryTimers.delete(kiloSessionId);
  }

  /** Cancel every pending spawned retry except the one for the newly opened id. */
  function clearOtherSpawnedRetries(kiloSessionId: KiloSessionId): void {
    for (const [id, timer] of spawnedRetryTimers) {
      if (id === kiloSessionId) continue;
      clearTimeout(timer);
      spawnedRetryTimers.delete(id);
    }
  }

  /**
   * Re-open a spawned session that answered NOT_FOUND, unless the caller has
   * moved on. The session stays in its loading state until the row is readable
   * or the retry budget runs out.
   */
  function scheduleSpawnedRetry(open: SessionOpen): void {
    const delay = config.spawnedSessionOpen?.retryDelayMs ?? DEFAULT_SPAWNED_RETRY_DELAY_MS;
    clearSpawnedRetry(open.kiloSessionId);
    spawnedRetryTimers.set(
      open.kiloSessionId,
      scheduleUnrefdTimer(() => {
        spawnedRetryTimers.delete(open.kiloSessionId);
        if (open.expectedGeneration !== switchGeneration) return;
        void switchSession(open.kiloSessionId);
      }, delay)
    );
  }

  /**
   * Record a session the server answered as not available. Recently touched
   * ids survive eviction; the active session is never evicted.
   */
  function rememberDeniedSession(kiloSessionId: KiloSessionId): void {
    addBoundedKeeping(
      deniedSessionIds,
      kiloSessionId,
      DENIED_SESSION_MEMORY_MAX_SESSIONS,
      activeSessionId
    );
  }

  /**
   * Ask the consumer to delete the page it persisted for a session. The open
   * already has its terminal error, so the request never delays or fails it: a
   * synchronous throw and a rejected promise are both dropped, like a cache
   * write.
   */
  function invalidateCachedPageForSession(kiloSessionId: KiloSessionId): void {
    const invalidate = config.invalidateCachedSnapshotPage;
    if (!invalidate) return;
    try {
      const result = invalidate(kiloSessionId);
      if (result) {
        void result.catch(() => {
          // A cache failure must not change the open's outcome.
        });
      }
    } catch {
      // A cache failure must not change the open's outcome.
    }
  }

  /**
   * A switch away caches the outgoing session's page, and that cache write can
   * already hold the optimistic row a send inserted before it settled. Drop the
   * row from that session's cached first page so returning to it does not paint
   * a prompt the server never received.
   */
  function forgetCachedOptimisticRow(kiloSessionId: KiloSessionId, messageId: string): void {
    const read = config.readCachedSnapshotPage;
    const write = config.writeCachedSnapshotPage;
    if (!read || !write) return;
    const drop = (page: CachedSessionSnapshotPage | null): void => {
      if (!page || !page.messages.some(message => message.info.id === messageId)) return;
      write({
        ...page,
        messages: page.messages.filter(message => message.info.id !== messageId),
      });
    };
    try {
      const page = read(kiloSessionId);
      if (page instanceof Promise) {
        void page.then(drop).catch(() => {
          // An unreadable cache keeps its page; the row is still gone from the
          // transcript that owned it.
        });
        return;
      }
      drop(page);
    } catch {
      // A cache failure must not turn a send failure into a thrown one.
    }
  }

  /**
   * Whether the chat's cached first page holds the confirmed record of a
   * message. `switchSession` clears the storage of the session it leaves, so
   * after a mid-send switch the cached page is the only place a confirmation
   * that landed before the switch survives.
   */
  async function pageShowsConfirmedUserMessage(
    kiloSessionId: KiloSessionId,
    messageId: string
  ): Promise<boolean> {
    const read = config.readCachedSnapshotPage;
    if (!read) return false;
    try {
      const page = await read(kiloSessionId);
      return (
        page?.messages.some(
          message =>
            message.info.id === messageId &&
            message.info.role === 'user' &&
            message.info.synthetic !== true
        ) ?? false
      );
    } catch {
      // An unreadable cache is a miss, never a failed send.
      return false;
    }
  }

  /** Caches the loaded session's page before it is left, so a return paints at once. */
  function cacheActiveSessionPage(): void {
    if (
      !config.writeCachedSnapshotPage ||
      currentSession === null ||
      activeSessionId === null ||
      store.get(fetchedSessionDataAtom)?.kiloSessionId !== activeSessionId ||
      store.get(isLoadingAtom) ||
      store.get(isRefreshingCachedTranscriptAtom)
    ) {
      return;
    }
    const sessionConfig = store.get(sessionConfigAtom);
    try {
      config.writeCachedSnapshotPage({
        info: { id: activeSessionId },
        messages: store.get(messagesListAtom),
        nextCursor: olderMessagesCursor,
        omittedItemCount: store.get(olderMessagesOmittedItemCountAtom),
        preparationAttempts: store.get(preparationAttemptsAtom),
        commits: store.get(commitsAtom),
        ...(activeSessionType === 'cloud-agent' && sessionConfig ? { sessionConfig } : {}),
      });
    } catch {
      // A cache failure must not prevent navigation.
    }
  }

  async function switchSession(kiloSessionId: KiloSessionId): Promise<void> {
    cacheActiveSessionPage();
    clearOtherSpawnedRetries(kiloSessionId);
    const preserveTranscript = preserveTranscriptOnOpen(kiloSessionId);
    const expectedGeneration = beginSessionOpen(kiloSessionId);
    const resolvedFailures = seedResolvedDeliveryFailures(kiloSessionId, expectedGeneration);

    const open = startCleanSessionOpen(
      kiloSessionId,
      expectedGeneration,
      preserveTranscript,
      resolvedFailures
    );
    watchCachedPage(open);
    const data = await fetchOpenSessionData(open);
    if (!data) return;
    store.set(fetchedSessionDataAtom, data);

    // Populate session metadata eagerly. `startCleanSessionOpen` already created
    // or reused this open's storage, and a cached page can land in it through
    // `applyPage` before the live snapshot replay populates it further.
    store.set(sessionConfigAtom, sessionConfigFromFetchedSession(kiloSessionId, data));
    store.set(sessionIdAtom, data.cloudAgentSessionId);

    config.onKiloSessionCreated?.(kiloSessionId);

    const session = createOpenSession(open);
    if (expectedGeneration !== switchGeneration) {
      session.destroy();
      return;
    }
    currentSession = session;
    connectOpenSession(open, session);
  }

  /**
   * A retry of a failed metadata refresh must keep the transcript mounted.
   * A real session switch (or a caller without caching) still starts clean.
   */
  function preserveTranscriptOnOpen(kiloSessionId: KiloSessionId): boolean {
    // A session recorded as not available does not use the caller's page.
    const cacheDenied = deniedSessionIds.has(kiloSessionId);
    return Boolean(
      config.readCachedSnapshotPage &&
      !cacheDenied &&
      activeSessionId === kiloSessionId &&
      currentSession === null &&
      store.get(messagesListAtom).length > 0
    );
  }

  /** Retires the previous open and reserves the generations this open checks. */
  function beginSessionOpen(kiloSessionId: KiloSessionId): number {
    stopCachedPageSubscription();
    for (const cleanup of metadataRecoveryCleanups) cleanup();
    metadataRecoveryCleanups = [];
    resetChildSessionHydration();
    switchGeneration += 1;
    const expectedGeneration = switchGeneration;
    activeSessionId = kiloSessionId;
    activeSessionType = null;
    store.set(
      resolvedDeliveryFailuresRevisionAtom,
      store.get(resolvedDeliveryFailuresRevisionAtom) + 1
    );
    store.set(supersededInFlightRevisionAtom, store.get(supersededInFlightRevisionAtom) + 1);
    stateUnsub?.();
    stateUnsub = null;
    currentSession?.destroy();
    currentSession = null;
    setIndicator(null);
    return expectedGeneration;
  }

  /**
   * Seeds the durable memory of retried delivery failures for this session.
   * The record already held for this session is reused, so a resolution
   * recorded while another session was active suppresses the replay even if
   * the durable read below returns the pre-write list. The read is not
   * awaited: if it lands after the DO's replay already applied a resolved
   * failure, the prune below removes the whole failure; if it lands first,
   * the predicate suppresses it.
   */
  function seedResolvedDeliveryFailures(
    kiloSessionId: KiloSessionId,
    expectedGeneration: number
  ): Set<string> {
    const resolvedFailures = resolvedFailuresForSession(kiloSessionId);
    if (!config.readResolvedDeliveryFailures) return resolvedFailures;
    void config
      .readResolvedDeliveryFailures(kiloSessionId)
      .then(ids => {
        if (expectedGeneration !== switchGeneration) return;
        for (const id of ids) {
          resolvedFailures.add(id);
        }
        if (ids.length > 0) {
          store.set(
            resolvedDeliveryFailuresRevisionAtom,
            store.get(resolvedDeliveryFailuresRevisionAtom) + 1
          );
        }
        for (const id of ids) {
          // `clearFailedMessage` reports when the pruned entry was also the
          // failure that set the terminal error and has undone it. That
          // error reached `errorAtom` through `config.onError`, which the
          // service state cannot reach, so clear it here: the predicate path
          // never applies the failure at all, and the two must agree.
          if (currentSession?.state.clearFailedMessage(id)) {
            store.set(errorAtom, null);
            store.set(failedHistoryKindAtom, null);
          }
        }
      })
      .catch(() => {
        // An unreadable memory is a miss, never a failed open.
      });
    return resolvedFailures;
  }

  function seedPendingSendConfirmations(
    kiloSessionId: KiloSessionId,
    expectedGeneration: number
  ): Promise<void> {
    if (!config.readPendingSendConfirmations) return Promise.resolve();
    // Nothing is stored for this session unless something is read back: one
    // entry per session ever opened would outlive every one of them.
    const pending = pendingConfirmationBySession.get(kiloSessionId) ?? new Map<string, string>();
    // Not awaited: the first page arrives on its own schedule, and the
    // transcript subscription settles whatever is pending when it does.
    return config
      .readPendingSendConfirmations(kiloSessionId)
      .then(entries => {
        if (expectedGeneration !== switchGeneration) return;
        if (entries.length === 0) return;
        for (const entry of entries) {
          pending.set(entry.messageId, entry.text);
        }
        boundedPendingConfirmationInsert(kiloSessionId, pending);
        settleDeliveredFailedPrompt(kiloSessionId);
      })
      .catch(() => {
        // An unreadable memory is a miss, never a failed open.
      });
  }

  /** Resets the store for the new session and captures this open's flags. */
  function startCleanSessionOpen(
    kiloSessionId: KiloSessionId,
    expectedGeneration: number,
    preserveTranscript: boolean,
    resolvedFailures: Set<string>
  ): SessionOpen {
    // Clear session state immediately and show a loading indicator. A real
    // switch clears everything; a retry reopen keeps the transcript and the
    // composer settings through `preserveTranscript`.
    clearAllAtoms(preserveTranscript);
    remoteOptimisticIds.clear();
    // A prompt this session failed to deliver is this session's draft: restore
    // it so returning to the chat offers the retry.
    store.set(failedPromptAtom, failedPromptBySession.get(kiloSessionId)?.text ?? null);
    store.set(rootSessionIdAtom, kiloSessionId);
    store.set(isLoadingAtom, true);
    // A retry that keeps the transcript mounted must also keep advertising that
    // the visible rows are being refetched: the rows stay, the refresh is the
    // wait the user is in.
    store.set(isRefreshingCachedTranscriptAtom, preserveTranscript);

    const jotaiStorage = store.get(sessionStorageAtom) ?? createJotaiStorage(store);
    store.set(sessionStorageAtom, jotaiStorage);
    return {
      denied: false,
      initialResolvedSession: null,
      kiloSessionId,
      expectedGeneration,
      preserveTranscript,
      initialPageGeneration: loadOlderGeneration,
      storage: jotaiStorage,
      resolvedFailures,
      pendingSendConfirmationsReady: seedPendingSendConfirmations(
        kiloSessionId,
        expectedGeneration
      ),
      // A session the server already refused does not use the caller's page
      // until it confirms access again.
      acceptCachedPage: !deniedSessionIds.has(kiloSessionId),
      cachedPageApplied: false,
      cacheReadPending: false,
      surfaceDeferredOpenFailure: null,
    };
  }

  function applyCachedPage(open: SessionOpen, cachedPage: CachedSessionSnapshotPage | null): void {
    if (
      !cachedPage ||
      !open.acceptCachedPage ||
      open.cachedPageApplied ||
      open.expectedGeneration !== switchGeneration
    ) {
      return;
    }
    if (applyPage({ ...cachedPage, kind: 'success' }, open.initialPageGeneration, true) === null)
      return;
    open.cachedPageApplied = true;
    open.cacheReadPending = false;
    stopCachedPageSubscription();
    store.set(cachedTranscriptSessionIdAtom, open.kiloSessionId);
    transcriptRows.restore(cachedPage);
    // Settings are cached only for Cloud Agent sessions, so the composer can show
    // that session's controls until the live metadata confirms them.
    if (cachedPage.sessionConfig && store.get(sessionConfigAtom) === null) {
      store.set(sessionConfigAtom, cachedPage.sessionConfig);
      if (store.get(activeSessionTypeAtom) === null) {
        store.set(activeSessionTypeAtom, 'cloud-agent');
        store.set(supportsAttachmentsAtom, true);
      }
    }
    store.set(isLoadingAtom, false);
    // Rows are on screen but they are the cached page: the live transcript
    // is still being fetched, so the open is refreshing, not done.
    store.set(isRefreshingCachedTranscriptAtom, true);
  }

  function readCachedPageForOpen(open: SessionOpen): Promise<void> | null {
    const { readCachedSnapshotPage } = config;
    if (
      !readCachedSnapshotPage ||
      open.preserveTranscript ||
      !open.acceptCachedPage ||
      open.cachedPageApplied
    ) {
      return null;
    }
    return readCachedPage(
      () => readCachedSnapshotPage(open.kiloSessionId),
      cachedPage => applyCachedPage(open, cachedPage)
    );
  }

  function stopCachedPageSubscription(): void {
    cachedPageSubscriptionCleanup?.();
    cachedPageSubscriptionCleanup = null;
  }

  /**
   * Watches for a cache page that lands after the open started, such as a
   * streamed server hydration, and applies it while live replay has not begun.
   */
  function watchCachedPage(open: SessionOpen): void {
    stopCachedPageSubscription();
    const subscribe = config.subscribeCachedSnapshotPage;
    if (!subscribe || !config.readCachedSnapshotPage) return;
    if (open.preserveTranscript || !open.acceptCachedPage || open.cachedPageApplied) return;
    let stopped = false;
    const unsubscribe = subscribe(kiloSessionId => {
      if (stopped || kiloSessionId !== open.kiloSessionId) return;
      // Hydration can notify while React is rendering; apply after the render.
      queueMicrotask(() => {
        if (stopped) return;
        void readCachedPageForOpen(open);
      });
    });
    cachedPageSubscriptionCleanup = () => {
      stopped = true;
      unsubscribe();
    };
  }

  /** Starts this open's cached-transcript read, when the caller keeps a cache. */
  function startCachedPageRead(open: SessionOpen): void {
    const pendingCacheRead = readCachedPageForOpen(open);
    if (!pendingCacheRead) return;
    // While this open's cached-transcript read is in flight a retryable
    // metadata failure must not decide the screen: a warm offline open would
    // otherwise flash the terminal error over cached rows that were seconds
    // from painting.
    open.cacheReadPending = true;
    void pendingCacheRead.finally(() => {
      open.cacheReadPending = false;
      const surface = open.surfaceDeferredOpenFailure;
      open.surfaceDeferredOpenFailure = null;
      surface?.();
    });
  }

  /**
   * Fetches this open's session metadata and classifies a failure into its
   * outcome. Returns null when the open stops: denied, retryable, or stale.
   */
  async function fetchOpenSessionData(open: SessionOpen): Promise<FetchedSessionData | null> {
    const { kiloSessionId, expectedGeneration } = open;
    let data: FetchedSessionData;
    try {
      startCachedPageRead(open);
      if (config.fetchCloudSession || config.fetchCloudSnapshotPage) {
        const initialResolvedSession = await config.resolveSession(kiloSessionId);
        if (expectedGeneration !== switchGeneration) return null;
        open.initialResolvedSession = initialResolvedSession;
        if (
          initialResolvedSession.type === 'cloud-agent' &&
          isControlPlaneSessionId(initialResolvedSession.cloudAgentSessionId)
        ) {
          activeCloudSessionId = initialResolvedSession.cloudAgentSessionId;
          if (config.fetchCloudSnapshotPage) {
            open.initialPageRead = readCloudSnapshotPage(
              config.fetchCloudSnapshotPage,
              activeCloudSessionId
            );
            void open.initialPageRead.then(read => {
              if (open.expectedGeneration !== switchGeneration || open.denied) return;
              if (read.kind === 'rejected' && denySessionOpen(open, read.error)) return;
              if (read.kind !== 'page' || !open.acceptCachedPage) return;
              if (open.initialPageGeneration !== loadOlderGeneration) return;
              store.set(rootSessionIdAtom, read.page.info.id);
              if (
                applyPage({ ...read.page, kind: 'success' }, open.initialPageGeneration, true) ===
                null
              )
                return;
              open.initialPageApplied = read.page;
              store.set(cachedTranscriptSessionIdAtom, open.kiloSessionId);
              // A late disk page must not overwrite this fresh, authorized read.
              open.acceptCachedPage = false;
              transcriptRows.restore(read.page);
              store.set(isLoadingAtom, false);
              store.set(isRefreshingCachedTranscriptAtom, false);
            });
          }
        }
      }

      if (activeCloudSessionId) {
        if (!config.fetchCloudSession) {
          throw new Error('Cloud Agent workspace sessions require fetchCloudSession');
        }
        const metadata = cloudSessionMetadataSchema.parse(
          await config.fetchCloudSession(activeCloudSessionId)
        );
        if (metadata.sessionId !== activeCloudSessionId) {
          throw new Error('Cloud Agent session mismatch');
        }
        data = {
          kiloSessionId,
          cloudAgentSessionId: activeCloudSessionId,
          title: metadata.title ?? null,
          organizationId: metadata.orgId ?? null,
          gitUrl: metadata.gitUrl ?? null,
          gitBranch: metadata.upstreamBranch ?? metadata.branchName ?? null,
          worktreeId: metadata.worktreeId ?? null,
          environmentId: metadata.environmentId ?? null,
          mode: metadata.mode ?? null,
          model: metadata.model ?? null,
          variant: metadata.variant ?? null,
          repository: metadata.githubRepo ?? null,
          isInitiated: Boolean(metadata.initiatedAt),
          isPreparingAsync: !metadata.preparedAt,
          ...(metadata.routeReady === undefined ? {} : { routeReady: metadata.routeReady }),
          ...(metadata.hostedStorageLimit === true ? { hostedStorageLimit: true } : {}),
          prompt: metadata.prompt ?? null,
          initialMessageId: metadata.initialMessageId ?? null,
          ...(metadata.runtimeAgents ? { runtimeAgents: metadata.runtimeAgents } : {}),
          associatedPr: metadata.associatedPr ?? null,
          totalCostMicrodollars: metadata.totalCostMicrodollars ?? null,
          createdOnPlatform: metadata.createdOnPlatform ?? null,
          profileId: metadata.profileId ?? null,
        };
      } else {
        data = await config.fetchSession(kiloSessionId);
      }
    } catch (err) {
      if (open.expectedGeneration !== switchGeneration) return null;
      if (open.denied || denySessionOpen(open, err)) return null;
      if (config.readCachedSnapshotPage) {
        const retry = () => {
          if (open.expectedGeneration !== switchGeneration) return;
          void switchSession(open.kiloSessionId);
        };
        const hooks = config.lifecycleHooks;
        if (hooks?.onOnline) metadataRecoveryCleanups.push(hooks.onOnline(retry));
        if (hooks?.onVisibilityChange) {
          metadataRecoveryCleanups.push(hooks.onVisibilityChange(retry, () => {}));
        }
      }
      const surfaceFailure = () => {
        if (open.expectedGeneration !== switchGeneration) return;
        if (store.get(messagesListAtom).length === 0 && config.isStalledTransportError?.(err)) {
          return;
        }
        store.set(isLoadingAtom, false);
        store.set(isRefreshingCachedTranscriptAtom, false);
        const detail = formatErrorDetail(err);
        setIndicator({
          type: 'error',
          message: detail.message,
          timestamp: Date.now(),
          code: detail.code,
          ...(detail.detail === undefined ? {} : { detail: detail.detail }),
        });
      };
      if (!open.cacheReadPending) {
        surfaceFailure();
      } else {
        open.surfaceDeferredOpenFailure = surfaceFailure;
      }
      // A failed open will not paint a page that lands later, so stop waiting
      // for streamed cache updates.
      stopCachedPageSubscription();
      return null;
    }
    if (open.expectedGeneration !== switchGeneration || open.denied) return null;
    // The server confirmed this id, so its page may be used again.
    deniedSessionIds.delete(open.kiloSessionId);
    spawnedSessions.delete(open.kiloSessionId);
    clearSpawnedRetry(open.kiloSessionId);
    return data;
  }

  function denySessionOpen(open: SessionOpen, error: unknown): boolean {
    const { code } = readCloudAgentErrorFields(error);
    if (code !== 'NOT_FOUND' && code !== 'UNAUTHORIZED' && code !== 'FORBIDDEN') return false;
    stopCachedPageSubscription();
    if (code === 'NOT_FOUND' && takeSpawnedRetry(open.kiloSessionId)) {
      open.denied = true;
      open.acceptCachedPage = false;
      stateUnsub?.();
      stateUnsub = null;
      currentSession?.destroy();
      currentSession = null;
      store.set(isLoadingAtom, true);
      setIndicator(null);
      scheduleSpawnedRetry(open);
      return true;
    }
    open.denied = true;
    clearSpawnedRetry(open.kiloSessionId);
    spawnedSessions.delete(open.kiloSessionId);
    open.acceptCachedPage = false;
    open.surfaceDeferredOpenFailure = null;
    stateUnsub?.();
    stateUnsub = null;
    currentSession?.destroy();
    currentSession = null;
    rememberDeniedSession(open.kiloSessionId);
    invalidateCachedPageForSession(open.kiloSessionId);
    clearAllAtoms();
    store.set(isLoadingAtom, false);
    const detail =
      code === 'NOT_FOUND'
        ? { message: CHILD_SESSION_NOT_FOUND_MESSAGE, code: 'child-session-not-found' as const }
        : formatErrorDetail(error);
    setIndicator({ type: 'error', ...detail, timestamp: Date.now() });
    return true;
  }

  /**
   * The transport callbacks of one open. The session they belong to is built
   * from this object, so it is read through `getSession` at callback time.
   * Bodies run only while this open is the current one: the fence added on
   * return drops every callback of a superseded open, so a body may assume its
   * open is still active.
   */
  function buildOpenSessionCallbacks(
    open: SessionOpen,
    getSession: () => CloudAgentSession
  ): OpenSessionCallbacks {
    const expectedGeneration = open.expectedGeneration;
    const handlers: OpenSessionHandlers = {
      onSessionCreated: info => {
        if (info.parentID == null) {
          // Adopt the server-reported root session ID so message
          // filtering works even when switchSession was called with a
          // cast cloudAgentSessionId (the createAndStart path).
          store.set(rootSessionIdAtom, info.id);
          const fetched = store.get(fetchedSessionDataAtom);
          if (activeCloudSessionId && fetched && info.title !== undefined) {
            store.set(fetchedSessionDataAtom, { ...fetched, title: info.title });
          }
          store.set(isLoadingAtom, false);
          // The snapshot replay is the landing signal for a cached open that
          // has no page-aware read: without `fetchSnapshotPage` the transport
          // never calls `onInitialPageLoaded`, and the legacy `fetchSnapshot`
          // fallback of the cloud-agent and read-only transports never emits
          // `onReplayComplete` either, so a cached-page refresh that waited for
          // those would stay advertised forever. With `fetchSnapshotPage` the
          // live page already cleared it (and arrives before this replay), so
          // the refresh keeps its page-scoped clear there.
          if (!config.fetchSnapshotPage) {
            store.set(isRefreshingCachedTranscriptAtom, false);
          }
          // A fresh replay is starting (initial connect or a reconnect);
          // onReplayComplete flips this back off once it's done.
          setRemoteHistoryReplaying(true);
          // Snapshot live post-clear ids before snapshot upserts land.
          postClearSurvivorIds = store.get(transcriptClearedAtom)
            ? new Set(getSession().storage.getMessageIds())
            : null;
          if (info.model) {
            updateObservedModel(
              toModelSelection(
                { providerID: info.model.providerID, modelID: info.model.id },
                info.model.variant
              ),
              'session'
            );
          }
        }
      },

      onSessionUpdated: info => {
        const rootSessionId = store.get(rootSessionIdAtom);
        const fetched = store.get(fetchedSessionDataAtom);
        if (
          activeCloudSessionId &&
          rootSessionId === info.id &&
          fetched &&
          info.title !== undefined
        ) {
          store.set(fetchedSessionDataAtom, { ...fetched, title: info.title });
        }
        if (rootSessionId === info.id && info.model) {
          updateObservedModel(
            toModelSelection(
              { providerID: info.model.providerID, modelID: info.model.id },
              info.model.variant
            ),
            'session'
          );
        }
      },
      onQuestionAsked: (requestId, questions) => {
        if (!questions) return;
        const next = upsertByRequestId(store.get(pendingQuestionsAtom), {
          requestId,
          questions,
        });
        store.set(pendingQuestionsAtom, next);
        store.set(activeQuestionAtom, next[0] ?? null);
      },
      onQuestionResolved: requestId => {
        const next = removePendingRequest(store.get(pendingQuestionsAtom), requestId);
        store.set(pendingQuestionsAtom, next);
        store.set(activeQuestionAtom, next[0] ?? null);
      },
      onPermissionAsked: (requestId, permission, patterns, metadata, always) => {
        if (!permission) return;
        const next = upsertByRequestId(store.get(pendingPermissionsAtom), {
          requestId,
          permission,
          patterns: patterns ?? [],
          metadata: metadata ?? {},
          always: always ?? [],
        });
        store.set(pendingPermissionsAtom, next);
        store.set(activePermissionAtom, next[0] ?? null);
      },
      onPermissionResolved: requestId => {
        const next = removePendingRequest(store.get(pendingPermissionsAtom), requestId);
        store.set(pendingPermissionsAtom, next);
        store.set(activePermissionAtom, next[0] ?? null);
      },
      onSuggestionAsked: (requestId, text, actions, callId) => {
        store.set(activeSuggestionAtom, { requestId, text, actions, callId });
      },
      onSuggestionResolved: requestId => {
        const as = store.get(activeSuggestionAtom);
        if (as?.requestId === requestId) store.set(activeSuggestionAtom, null);
      },
      onResolved: resolved => {
        activeSessionType = resolved.type;
        store.set(sessionTypeAtom, resolved.type);
        store.set(activeSessionTypeAtom, resolved.type);
        // Seed capabilities from the resolved session so the initial gate
        // reflects whatever the mobile-side `resolveSession` adapter had
        // to work with (e.g. the current `activeSessions.list` snapshot).
        // An absent snapshot still reports supported (optimistic); subsequent
        // heartbeat changes arrive via `onCliCapabilitiesReported` and
        // overwrite this, including an explicit downgrade.
        currentCapabilities = resolved.type === 'remote' ? resolved.capabilities : undefined;
        recomputeSupportsAttachments(resolved.type);
        updateCapabilityAtoms(getSession());
      },
      onRemoteModelStateChange: handleRemoteModelStateChange,
      onRemoteCommandStateChange: state => {
        store.set(remoteCommandStateAtom, state);
      },
      onComposerCapabilityChange: () => {
        const activeSession = getSession();
        if (currentSession === activeSession) updateCapabilityAtoms(activeSession);
      },
      onCliCapabilitiesReported: capabilities => {
        currentCapabilities = capabilities;
        recomputeSupportsAttachments(activeSessionType);
      },
      onReplayComplete: () => {
        setRemoteHistoryReplaying(false);
        store.set(isLoadingAtom, false);
        store.set(isRefreshingCachedTranscriptAtom, false);
        // `/clear` with no successful post-clear send: drop the replayed
        // snapshot down to live post-clear ids only. No id/timestamp
        // comparison across hosts — survivors were local when replay started.
        // First successful send clears the marker, so this path does not run
        // after the user continues the conversation.
        const survivors = postClearSurvivorIds;
        postClearSurvivorIds = null;
        if (!store.get(transcriptClearedAtom) || survivors === null) return;
        const session = getSession();
        runStorageBatch(session.storage, () => {
          for (const messageId of session.storage.getMessageIds()) {
            if (!survivors.has(messageId)) {
              session.storage.deleteMessage(messageId);
            }
          }
        });
      },

      onBranchChanged: branch => {
        const currentFetched = store.get(fetchedSessionDataAtom);
        if (currentFetched) {
          store.set(fetchedSessionDataAtom, { ...currentFetched, gitBranch: branch });
        }
        config.onBranchChanged?.(branch);
      },
      onError: (message, failure) => {
        // Suppress the one-shot "Aborted" produced by this manager's own
        // interrupt() call. The service emits this after a user-initiated
        // Stop, and the interrupt path already handles composer unlock +
        // indicator. Letting it through to errorAtom would disable the
        // composer despite canSend being correctly restored by
        // restoreAfterInterrupt. The guard is consumed on match (one-shot) so
        // unrelated or subsequent Aborted events still surface.
        if (message === 'Aborted' && pendingInterruptSession === getSession()) {
          clearPendingInterrupt();
          return;
        }
        // An open that fails before the stream connects (for example, a refused
        // stream ticket) gets no replay to end its loading state, so the
        // failure ends it and shows why.
        const failedOpen = store.get(isLoadingAtom) || store.get(isRefreshingCachedTranscriptAtom);
        store.set(errorAtom, message);
        store.set(failedHistoryKindAtom, failure ? { kind: failure.kind } : null);
        // The live transcript will not replace the cached rows now: the error
        // indicator owns the stale-rows state, so the refresh indicator stops.
        store.set(isRefreshingCachedTranscriptAtom, false);
        if (failedOpen) {
          store.set(isLoadingAtom, false);
          setIndicator({ type: 'error', message, timestamp: Date.now() });
        }
      },
      onChildSessionError: (childSessionId, message) => {
        const next = new Map(store.get(childSessionErrorsAtom));
        next.set(childSessionId, message);
        store.set(childSessionErrorsAtom, next);
      },
      onMessageFailed: (_messageId, deliveryState) => {
        if (deliveryState.reason !== 'exhausted') return;
        setIndicator(codedIndicator('error', 'message-delivery-failed'));
      },
      onEvent: event => {
        if (event.type === 'cloud.hosted.status') {
          // The background precreate can settle after the first metadata read. Apply the state to
          // the session this event names, never to a chat opened after it.
          if (currentSession !== getSession() || event.cloudSessionId !== store.get(sessionIdAtom))
            return;
          const current = store.get(fetchedSessionDataAtom);
          if (current === null) return;
          const next = event.hostedStorageLimit ? true : undefined;
          if (current.hostedStorageLimit === next) return;
          // `exactOptionalPropertyTypes` forbids writing undefined into an optional property, so
          // the false state is represented by omitting the key.
          const rest = { ...current };
          delete rest.hostedStorageLimit;
          store.set(
            fetchedSessionDataAtom,
            event.hostedStorageLimit ? { ...rest, hostedStorageLimit: true } : rest
          );
          return;
        }
        if (event.type === 'workspace.preparation.settled') {
          if (currentSession !== getSession() || event.cloudSessionId !== store.get(sessionIdAtom))
            return;
          workspacePreparationSettledRevision += 1;
          if (hasWorkspaceStopRetry()) setIndicator(null);
          return;
        }
        if (event.type === 'background.activity') {
          store.set(backgroundActivityAtom, event.state);
          return;
        }
        if (event.type === 'agent-board.state') {
          store.set(agentBoardAtom, event.state);
          return;
        }
        if (
          event.type === 'cloud.message.queued' ||
          event.type === 'cloud.message.sent' ||
          event.type === 'cloud.message.completed' ||
          event.type === 'cloud.message.failed' ||
          event.type === 'cloud.message.canceled'
        ) {
          const receipt = commandReceiptsAwaitingResponse.get(event.messageId);
          if (receipt) receipt.acknowledged = true;
        }
        if (
          (event.type === 'cloud.message.sent' && event.turnType === 'command') ||
          event.type === 'cloud.message.completed' ||
          (event.type === 'cloud.message.failed' &&
            event.accepted !== false &&
            (event.accepted === true || event.delivery === 'sent'))
        ) {
          settlePendingSendConfirmation(open.kiloSessionId, event.messageId);
          void open.pendingSendConfirmationsReady.then(() => {
            if (open.expectedGeneration !== switchGeneration) return;
            settlePendingSendConfirmation(open.kiloSessionId, event.messageId);
          });
        }
        if (event.type === 'session.status' && event.sessionId !== store.get(rootSessionIdAtom)) {
          const statuses = new Map(store.get(childSessionStatusesAtom));
          statuses.set(event.sessionId, event.status);
          store.set(childSessionStatusesAtom, statuses);
          if (event.status.type === 'busy') {
            const errors = new Map(store.get(childSessionErrorsAtom));
            errors.delete(event.sessionId);
            store.set(childSessionErrorsAtom, errors);
          }
        }
        if (event.type === 'cloud.message.failed' && !open.resolvedFailures.has(event.messageId)) {
          store.set(billingFailureAtom, event.billingFailure ?? null);
        } else if (
          event.type === 'cloud.message.queued' ||
          event.type === 'cloud.message.sent' ||
          event.type === 'cloud.message.completed'
        ) {
          store.set(billingFailureAtom, null);
        }
        const session = getSession();
        const eventSessionId = chatEventSessionId(event);
        if (eventSessionId !== null) {
          clearStaleChildSessionHydrationError(session.storage, eventSessionId);
        }
        if (
          event.type === 'worktree.changes.ready' ||
          event.type === 'workspace.artifacts.changed' ||
          event.type === 'connected'
        ) {
          const cloudSessionId = store.get(sessionIdAtom);
          if (!cloudSessionId || event.cloudSessionId !== cloudSessionId) return;
          if (event.type === 'connected') {
            store.set(
              worktreeChangesRefreshAtom,
              withConnectionBump(store.get(worktreeChangesRefreshAtom), cloudSessionId)
            );
            store.set(
              workspaceArtifactsRefreshAtom,
              withConnectionBump(store.get(workspaceArtifactsRefreshAtom), cloudSessionId)
            );
            return;
          }
          const refreshAtom =
            event.type === 'worktree.changes.ready'
              ? worktreeChangesRefreshAtom
              : workspaceArtifactsRefreshAtom;
          const previous = store.get(refreshAtom);
          if (event.revision <= (previous?.revision ?? 0)) return;
          store.set(refreshAtom, withRevision(previous, cloudSessionId, event.revision));
          return;
        }
        if (event.type === 'commands.available') {
          // Replace the catalog wholesale. The DO sends the full list on
          // every connect, so we never need to merge incrementally. The bound
          // status is replaced with it: a catalog the wrapper bounded keeps its
          // notice, and an unbounded one clears any previous notice.
          store.set(availableCommandsAtom, event.commands);
          store.set(availableCommandsCatalogStatusAtom, event.catalogStatus ?? null);
          return;
        }
        if (event.type === 'queue.changed' && activeSessionType === 'remote') {
          // The authoritative reconciliation of an optimistic row is the
          // `message.updated` retarget below. A FIFO snapshot omits the
          // in-flight send and the just-started message, and child/subagent
          // snapshots are forwarded through this same path, so deleting an
          // optimistic row merely because its id left `queued` would drop the
          // prompt until the CLI echoes it back.
          return;
        }
        if (event.type === 'message.updated') {
          const rootSessionId = store.get(rootSessionIdAtom);
          if (rootSessionId !== null && event.info.sessionID !== rootSessionId) return;

          // A live message always wins: it's the freshest, most specific proof
          // of what model actually ran for this turn, more reliable than
          // `session.updated` (which can lag behind or never fire for a
          // per-request override that doesn't change the session's persisted
          // default). During the initial replay, only suppress this when
          // `session.created` already claimed a value for this connect cycle
          // — its snapshot-time value is fresher than an older replayed
          // message, but if it never had a model to begin with there's
          // nothing fresher to protect.
          const canApplyMessageObservation =
            !remoteHistoryReplaying || observedModelSource !== 'session';
          if (event.info.role === 'user') {
            // Remote optimistic retarget (per-id Set, never prompt text).
            // Reconcile the synthetic row inserted at send() with the
            // authoritative user message the CLI produced. Same id (new CLI
            // echoes messageID) → keep the row (the upsert just overwrote it)
            // and clear the id. Different id (old CLI) → the synthetic row is
            // orphaned; drop the oldest optimistic row and its id.
            if (
              activeSessionType === 'remote' &&
              !remoteHistoryReplaying &&
              remoteOptimisticIds.size > 0
            ) {
              if (remoteOptimisticIds.has(event.info.id)) {
                remoteOptimisticIds.delete(event.info.id);
              } else {
                const oldest = remoteOptimisticIds.values().next().value;
                if (oldest !== undefined) {
                  remoteOptimisticIds.delete(oldest);
                  session.storage.deleteMessage(oldest);
                }
              }
            }
            if (canApplyMessageObservation && event.info.model) {
              const selection = toModelSelection(event.info.model, event.info.variant);
              updateObservedModel(selection, 'message');
              clearOverrideIfDiverged(selection);
            }
            return;
          }

          // Compact/summarize turns (and stripped oversized `message.updated`
          // frames) are not picker-authoritative: they omit `agent`/`variant`
          // or mark `summary: true`, and writing those through would reset
          // mode/reasoning to empty/"unknown" values.
          if (event.info.summary === true || !event.info.agent) {
            return;
          }

          if (canApplyMessageObservation) {
            const selection = toModelSelection(
              { providerID: event.info.providerID, modelID: event.info.modelID },
              event.info.variant
            );
            updateObservedModel(selection, 'message');
            clearOverrideIfDiverged(selection);
          }

          // `info.agent` is the agent slug (e.g. 'code', 'e-code'); `info.mode`
          // is the visibility ('primary'|'subagent'|'all') and must not be used
          // as the picker's selected mode.
          const currentConfig = store.get(sessionConfigAtom);
          if (!currentConfig) return;
          const nextConfig = {
            ...currentConfig,
            mode: event.info.agent,
            ...(canApplyMessageObservation &&
            !(activeSessionType === 'cloud-agent' && store.get(cloudAgentModelOverrideAtom))
              ? {
                  model: event.info.modelID,
                  providerID: event.info.providerID,
                  variant: event.info.variant ?? null,
                }
              : {}),
          };
          if (
            currentConfig.model !== nextConfig.model ||
            currentConfig.providerID !== nextConfig.providerID ||
            currentConfig.mode !== nextConfig.mode ||
            currentConfig.variant !== nextConfig.variant
          ) {
            store.set(sessionConfigAtom, nextConfig);
          }
        }
      },
    };
    return fenceOpenSessionCallbacks(expectedGeneration, handlers);
  }

  /**
   * One place that fences an open's transport callbacks. Once another open
   * begins (or the manager is destroyed) `switchGeneration` moves, and every
   * callback of the retired open becomes inert: a late delivery cannot rewrite
   * the active session's root-id filter, error state, capabilities, remote
   * catalog, pending requests or child errors. Both the input and the result
   * are typed with every key required, so a callback added to the transport
   * contract fails to compile until it is listed here and therefore fenced.
   */
  function fenceOpenSessionCallbacks(
    expectedGeneration: number,
    handlers: OpenSessionHandlers
  ): OpenSessionHandlers {
    const fence =
      <A extends unknown[], R>(handler: (...args: A) => R) =>
      (...args: A): R | undefined => {
        if (expectedGeneration !== switchGeneration) return undefined;
        return handler(...args);
      };
    return {
      onSessionCreated: fence(handlers.onSessionCreated),
      onSessionUpdated: fence(handlers.onSessionUpdated),
      onQuestionAsked: fence(handlers.onQuestionAsked),
      onQuestionResolved: fence(handlers.onQuestionResolved),
      onPermissionAsked: fence(handlers.onPermissionAsked),
      onPermissionResolved: fence(handlers.onPermissionResolved),
      onSuggestionAsked: fence(handlers.onSuggestionAsked),
      onSuggestionResolved: fence(handlers.onSuggestionResolved),
      onResolved: fence(handlers.onResolved),
      onRemoteModelStateChange: fence(handlers.onRemoteModelStateChange),
      onRemoteCommandStateChange: fence(handlers.onRemoteCommandStateChange),
      onComposerCapabilityChange: fence(handlers.onComposerCapabilityChange),
      onCliCapabilitiesReported: fence(handlers.onCliCapabilitiesReported),
      onReplayComplete: fence(handlers.onReplayComplete),
      onBranchChanged: fence(handlers.onBranchChanged),
      onError: fence(handlers.onError),
      onChildSessionError: fence(handlers.onChildSessionError),
      onMessageFailed: fence(handlers.onMessageFailed),
      onEvent: fence(handlers.onEvent),
    };
  }

  /** Builds the transport callbacks and the session for one prepared open. */
  function createOpenSession(open: SessionOpen): CloudAgentSession {
    const { kiloSessionId, initialPageGeneration, storage, resolvedFailures } = open;
    stopCachedPageSubscription();

    // Persist the bounded page's cursor / hasOlderMessages / omittedItemCount
    // so `loadOlderMessages` can continue from where the transport left off.
    // This is a no-op for stale (pre-switchSession) callbacks because
    // `loadOlderGeneration` advances on every switch. The generation is
    // captured synchronously here, at callback creation time: reading
    // `loadOlderGeneration` from inside the callback would be tautological
    // when the same session id is switched twice in a row, because the
    // second switch's `clearAllAtoms()` advance lands before the first
    // switch's `onInitialPageLoaded` callback runs, letting a stale page
    // pass the generation check and clobber the active session's cursor
    // and omitted-item count.
    const recordInitialPage = (page: SessionSnapshotPage): void => {
      if (initialPageGeneration !== loadOlderGeneration) return;
      // The early page already seeded pagination. Replaying it must not rewind
      // a cursor the reader advanced while metadata was still in flight.
      if (open.initialPageApplied === page) {
        const data = store.get(fetchedSessionDataAtom);
        if (data && page.totalCostMicrodollars !== undefined) {
          store.set(fetchedSessionDataAtom, {
            ...data,
            totalCostMicrodollars: page.totalCostMicrodollars,
          });
        }
        store.set(cachedTranscriptSessionIdAtom, null);
        return;
      }
      if (activeCloudSessionId) store.set(rootSessionIdAtom, page.info.id);
      if (applyPage({ ...page, kind: 'success' }, initialPageGeneration, true) !== null) {
        // The stream replays these rows later; show them with the page's messages.
        transcriptRows.restore(page);
        // A bounded page can lag the stream; omissions are not deletion evidence.
        // Only an applied page can finish the current open's refresh.
        store.set(isRefreshingCachedTranscriptAtom, false);
        store.set(cachedTranscriptSessionIdAtom, null);
      }
    };

    // Once live replay can start, a slower cache must not overwrite it. Do not
    // await disk here: an unavailable cache must never delay a healthy open.
    open.acceptCachedPage = false;

    const callbacks = buildOpenSessionCallbacks(open, () => session);
    const session = createCloudAgentSession({
      kiloSessionId,
      resolveSession: id => {
        const resolved = open.initialResolvedSession;
        if (resolved) {
          open.initialResolvedSession = null;
          return Promise.resolve(resolved);
        }
        return config.resolveSession(id);
      },
      transport: {
        getTicket: config.getTicket,
        api: config.api,
        ...(config.fetchSnapshot ? { fetchSnapshot: config.fetchSnapshot } : {}),
        initialSnapshotRead: open.initialPageRead,
        ...(config.fetchCloudSnapshotPage
          ? { fetchCloudSnapshotPage: config.fetchCloudSnapshotPage }
          : {}),
        ...(config.fetchSnapshotPage ? { fetchSnapshotPage: config.fetchSnapshotPage } : {}),
        onInitialPageLoaded: recordInitialPage,
        userWebConnection: config.userWebConnection,
        lifecycleHooks: config.lifecycleHooks,
        websocketHeaders: config.websocketHeaders,
        toolDisplay: config.toolDisplay,
      },
      ...(config.websocketBaseUrl ? { websocketBaseUrl: config.websocketBaseUrl } : {}),
      storage,
      onToolAttachment: config.onToolAttachment,
      onFilePart: config.onFilePart,
      isDeliveryFailureResolved: messageId => resolvedFailures.has(messageId),
      ...callbacks,
    });
    return session;
  }

  /** Subscribes the fresh session's service state and starts its transport. */
  function connectOpenSession(open: SessionOpen, session: CloudAgentSession): void {
    subscribeToServiceState(session, {
      onFirstActivity: () => {
        // Fallback: clear loading when events flow even if no root
        // session.created was replayed (e.g. CLI snapshot failure).
        // While a remote session's initial history replay is in flight,
        // onReplayComplete owns the clear; clearing here would flash the
        // empty state before replayed messages land.
        if (!(activeSessionType === 'remote' && remoteHistoryReplaying)) {
          store.set(isLoadingAtom, false);
        }
        if (activeSessionType === 'remote') {
          config.onRemoteSessionOpened?.({ kiloSessionId: open.kiloSessionId });
        }
      },
    });
    session.connect();
  }

  async function send(input: {
    payload: SessionManagerSendPayload;
    attachments?: CloudAgentAttachments;
    attachmentParts?: RemoteAttachmentPart[];
    onOptimisticSend?: () => void;
    onModelUnavailable?: () => void;
  }): Promise<boolean> {
    store.set(errorAtom, null);
    store.set(failedHistoryKindAtom, null);
    interruptAwaitingIdleSession = null;
    if (store.get(agentStatusAtom).type !== 'disconnected' && !hasWorkspaceStopRetry()) {
      setIndicator(null);
    }

    // Snapshot before any await — switchSession() can retarget activeSessionId
    // and activeSessionType while send is in flight; we need the values that
    // were current when the user pressed send, not the post-switch ones.
    const kiloSessionId = activeSessionId;
    const sessionType = activeSessionType;
    const sessionAtSend = currentSession;

    // Client-side `/clear` for remote sessions: clear the local transcript view
    // only; never hit the transport (Decision 3/4).
    if (
      sessionType === 'remote' &&
      input.payload.type === 'command' &&
      input.payload.command === 'clear' &&
      input.payload.arguments === ''
    ) {
      clearTranscript();
      return true;
    }

    const messageId = generateMessageId();
    const messageText =
      input.payload.type === 'command'
        ? `/${input.payload.command}${input.payload.arguments ? ` ${input.payload.arguments}` : ''}`
        : input.payload.prompt;
    const remoteModelOverride = store.get(remoteModelOverrideAtom);
    const cloudAgentModelOverride = store.get(cloudAgentModelOverrideAtom);
    // Capture mode for `/new` agent inheritance (Decision 6). Stays in
    // `send` on the remote prompt branch; the payload builder is pure.
    if (input.payload.type === 'prompt' && sessionType === 'remote' && input.payload.mode) {
      lastPromptMode = input.payload.mode;
    }
    const transportPayload = buildTransportPayload({
      payload: input.payload,
      sessionType,
      remoteModelOverride,
      cloudAgentModelOverride,
      sessionConfig: sessionType !== 'remote' ? store.get(sessionConfigAtom) : null,
    });

    // Cloud prompts preserve messageId; their synthetic row keeps delivery failures
    // visible if the native message never arrives. Kilo v2 commands can expand under
    // a different id, so only server queue events create their temporary row;
    // acceptance removes it. Commands have no optimistic row for markSending or onOptimisticSend.
    // Older remote CLIs also assign ids; remoteOptimisticIds reconciles those echoes.
    const optimisticStorage = store.get(sessionStorageAtom);
    const optimisticSessionId = store.get(rootSessionIdAtom) ?? kiloSessionId;
    const insertedOptimisticRow =
      (input.payload.type === 'prompt' || sessionType === 'remote') &&
      Boolean(sessionAtSend && optimisticStorage && optimisticSessionId);
    const commandReceipt =
      sessionType === 'cloud-agent' && input.payload.type === 'command'
        ? { acknowledged: false }
        : null;
    if (commandReceipt) commandReceiptsAwaitingResponse.set(messageId, commandReceipt);
    try {
      if (insertedOptimisticRow && optimisticStorage && optimisticSessionId) {
        insertOptimisticUserMessage({
          storage: optimisticStorage,
          sessionId: optimisticSessionId,
          messageId,
          messageText,
          ...(input.attachments ? { attachments: input.attachments } : {}),
          ...(input.attachmentParts ? { attachmentParts: input.attachmentParts } : {}),
        });
        if (sessionType === 'remote') {
          remoteOptimisticIds.add(messageId);
        }
        markSending(messageId, true);
        // Signal the composer exactly once, after the row is in the transcript.
        input.onOptimisticSend?.();
      }

      if (!sessionAtSend) throw new Error('No active session');
      if (input.attachments && sessionType !== 'cloud-agent') {
        // The cloud-only `attachments` field is exclusive to cloud-agent
        // sessions. Remote CLI sessions (capable or not) go through the
        // new `attachmentParts` path. Reject loudly if a caller mixes them
        // up — this is a programmer error, not a user-recoverable state.
        throw new Error('Only Cloud Agent sessions support attachments');
      }
      if (input.attachmentParts && input.attachmentParts.length > 0) {
        if (
          sessionType !== 'remote' ||
          !cliCapabilitySupported(currentCapabilities?.attachments) ||
          config.supportsRemoteAttachmentParts !== true
        ) {
          // A non-null `attachmentParts` for a session whose CLI explicitly
          // reported `attachments: false` (or for a non-remote session) is a
          // UI-bug: the paperclip is supposed to be hidden whenever this gate
          // fails, so we should never see payload here. Refuse to forward
          // rather than silently drop — same policy as the cloud-only branch
          // above.
          //
          // The consumer path is part of the gate: the UI gate reports a
          // remote session supported only for a consumer that declared it can
          // deliver remote attachment parts, so a caller that supplies parts
          // without that declaration is the same kind of bug.
          throw new Error('Only capable remote CLI sessions support attachments');
        }
      }
      await sessionAtSend.send({
        payload: transportPayload,
        messageId,
        ...(input.attachments ? { attachments: input.attachments } : {}),
        ...(sessionType === 'remote' && remoteModelOverride ? { remoteModelOverride } : {}),
        ...(input.attachmentParts && input.attachmentParts.length > 0
          ? { attachmentParts: input.attachmentParts }
          : {}),
      });
      // A prompt the server accepted is no longer a draft, whether or not the
      // user is still on the session that sent it.
      if (kiloSessionId) failedPromptBySession.delete(kiloSessionId);
      if (currentSession !== sessionAtSend || activeSessionId !== kiloSessionId) return true;
      store.set(billingFailureAtom, null);
      store.set(failedPromptAtom, null);

      // User continued after `/clear`: drop the marker so a later reconnect
      // replays full history (pre-clear may reappear — accepted tradeoff).
      // Gate on the pre-await session id — a mid-flight switchSession + /clear
      // on B must not have A's resolving send clear B's marker.
      if (activeSessionId === kiloSessionId && store.get(transcriptClearedAtom)) {
        store.set(transcriptClearedAtom, false);
      }

      if (sessionType === 'remote' && kiloSessionId) {
        config.onRemoteSessionMessageSent?.({ kiloSessionId });
      }
      return true;
    } catch (err) {
      // The optimistic row belongs to the chat that sent it, not to whichever
      // chat is active by the time the send settles: a switch mid-send must not
      // leave the row behind. The chat may also have been reopened while the
      // send was in flight, so the mounted storage is cleaned too — its row can
      // come back from the page cached on the way out. The composer cleared its
      // draft when the row was inserted, so the text goes back to the sending
      // chat as well. The atom writes and the callback speak for the chat the
      // user is looking at, so they need that chat to still be the sending one;
      // the session object identity is deliberately not part of that test,
      // because reopening a chat replaces it.
      const stillOnSendingChat = activeSessionId === kiloSessionId;
      const mountedStorage = store.get(sessionStorageAtom);
      const mountedRow = mountedStorage?.getMessageInfo(messageId);
      // A confirmed record under this id is server history: the server accepted
      // the prompt and only the response was lost, so there is nothing to retry.
      // `switchSession` clears the storage it leaves, so after a switch the
      // confirmation survives only in the page cached on the way out.
      const delivered =
        commandReceipt?.acknowledged === true ||
        (stillOnSendingChat && mountedRow?.role === 'user' && mountedRow.synthetic !== true) ||
        (!stillOnSendingChat &&
          kiloSessionId !== null &&
          (await pageShowsConfirmedUserMessage(kiloSessionId, messageId)));
      if (optimisticStorage && optimisticStorage !== mountedStorage && !delivered) {
        optimisticStorage.deleteMessage(messageId);
      }
      if (
        !delivered &&
        mountedStorage &&
        mountedRow?.role === 'user' &&
        mountedRow.synthetic === true
      ) {
        mountedStorage.deleteMessage(messageId);
      }
      remoteOptimisticIds.delete(messageId);
      const detail = formatErrorDetail(err);
      // Only a transport-level failure leaves the outcome unknown: the request
      // may have reached the server, so the confirmed row can still arrive and
      // the text the caller restores must leave again when it does. An answer
      // that carries a code or an HTTP status is the server's own verdict on
      // this send, whatever `formatErrorDetail` labels it, so no row will ever
      // confirm it; so is a failure no transport could have delivered.
      const serverAnswered = readCloudAgentErrorFields(err).answeredByServer;
      const outcomeUnknown =
        !serverAnswered &&
        (detail.code === 'connection-failed' ||
          detail.code === 'connection-lost' ||
          detail.code === 'generic-error');
      if (kiloSessionId) {
        if (delivered) {
          failedPromptBySession.delete(kiloSessionId);
        } else {
          recordFailedPrompt(kiloSessionId, messageText, messageId);
          forgetCachedOptimisticRow(kiloSessionId, messageId);
          if (outcomeUnknown) {
            rememberPendingConfirmation(kiloSessionId, messageId, messageText);
          }
        }
      }
      // The server accepted the prompt and only the response was lost, so the
      // send succeeded: the confirmed row in the transcript owns the text. It is
      // not a draft the caller may put back — a client that restored it beside
      // the confirmed bubble showed the same message twice, and a second Send
      // duplicated it. The atom writes speak for the chat the user is looking
      // at, so they stay out of the switched-away case (see above).
      if (delivered) {
        if (stillOnSendingChat) {
          store.set(failedPromptAtom, null);
          store.set(billingFailureAtom, null);
        }
        return true;
      }
      if (
        sessionType === 'cloud-agent' &&
        serverAnswered &&
        detail.code === 'selected-model-unavailable'
      ) {
        input.onModelUnavailable?.();
      }
      if (!stillOnSendingChat) return false;
      store.set(failedPromptAtom, messageText);
      store.set(billingFailureAtom, parseCustomerBillingFailure(err));
      config.onSendFailed?.(messageText, detail.message, err);
      // A connection-level failure is what the "Agent connection lost" line
      // already states, so a disconnected agent keeps that line instead of
      // restating the same thing. A classified failure (credits, authorization,
      // service) is an answer from the server, so it must replace the stale
      // line: the reader needs that reason, and the server just proved the
      // connection is not the problem. Suppressing it left the failed send
      // silent on mobile, whose only failed-send surface is this indicator.
      const connectionFailure =
        detail.code === 'connection-failed' || detail.code === 'connection-lost';
      if (store.get(agentStatusAtom).type !== 'disconnected' || !connectionFailure) {
        setIndicator({
          type: 'error',
          message: detail.message,
          timestamp: Date.now(),
          code: detail.code,
          ...(detail.detail === undefined ? {} : { detail: detail.detail }),
        });
      }
      return false;
    } finally {
      commandReceiptsAwaitingResponse.delete(messageId);
      // The request is settled either way: the Sending cue is request-pending
      // state, so it must not outlive the call. Server delivery state (queued /
      // failed) takes over from here.
      markSending(messageId, false);
    }
  }

  /**
   * After Stop ACK, unlock the composer immediately. Remote `session.canSend`
   * keys on `ownerConnectionId`, which can briefly clear during the interrupt
   * round-trip (SESSION_OWNER_CHANGED / heartbeat race). Waiting on the next
   * heartbeat leaves the multiline TextInput non-editable (parent NotEnabled)
   * even though the CLI cancel already settled — Item 14 E2E gate. Sends while
   * the CLI is still winding down are queued CLI-side.
   */
  function restoreAfterInterrupt(session: CloudAgentSession): void {
    const cloudReady = isCloudReady(store.get(cloudStatusAtom), activeSessionType);
    const readOnly = activeSessionType === 'read-only';
    postInterruptUnlock = !readOnly;
    store.set(isStreamingAtom, false);
    store.set(isReadOnlyAtom, readOnly);
    store.set(canSendAtom, !readOnly && cloudReady);
    store.set(canInterruptAtom, session.canInterrupt && interruptAwaitingIdleSession !== session);
  }

  async function interrupt(): Promise<void> {
    if (!currentSession) return;
    // Snapshot before await — switchSession()/destroy() can swap currentSession while in flight.
    const session = currentSession;
    const agentStatus = store.get(agentStatusAtom);
    const preparationRevision = workspacePreparationSettledRevision;
    // Eagerly disable send/interrupt to prevent the user from sending a
    // message while the async interrupt HTTP call is in flight. We do NOT
    // call disconnect() — interrupt stops the agent but keeps the transport
    // alive so the user can continue the session.
    postInterruptUnlock = false;
    store.set(canSendAtom, false);
    store.set(canInterruptAtom, false);
    try {
      if (session.canInterrupt) {
        // Mark this session as the expected source of any "Aborted" error
        // so onError can suppress it without hiding real transport failures.
        // The guard expires on its own once this call settles: a service that
        // acknowledges the stop without ever reporting the abort must not
        // swallow a later genuine one.
        clearPendingInterrupt();
        pendingInterruptSession = session;
        await session.interrupt();
        if (pendingInterruptSession === session) {
          armPendingInterruptExpiry();
        }
      }
      if (currentSession === session) {
        const activityType = session.state.getActivity().type;
        if (activityType === 'busy' || activityType === 'retrying') {
          interruptAwaitingIdleSession = session;
        }
        restoreAfterInterrupt(session);
        setIndicator(codedIndicator('info', 'session-stopped'));
      }
    } catch (error) {
      // A rejected interrupt never aborts the turn, so nothing will report it.
      if (pendingInterruptSession === session) {
        clearPendingInterrupt();
      }
      if (currentSession === session) {
        const retryMessage = workspaceStopRetryMessage(error);
        // Prefer unlock over a stuck composer when the session is still writable.
        if (retryMessage === undefined) {
          restoreAfterInterrupt(session);
        } else {
          updateCapabilityAtoms(session);
          if (
            preparationRevision !== workspacePreparationSettledRevision ||
            !workspaceStopRetryApplies(agentStatus)
          )
            return;
        }
        // Never poison errorAtom — that disables the composer. Use the
        // transient indicator instead (Item 14 / Decision 2).
        setIndicator(codedIndicator('error', 'failed-to-stop-execution', retryMessage));
      }
    }
  }

  function updateFetchedAssociatedPr(pr: AssociatedPrData | null): void {
    const currentFetched = store.get(fetchedSessionDataAtom);
    if (currentFetched) {
      store.set(fetchedSessionDataAtom, { ...currentFetched, associatedPr: pr });
    }
  }

  function updateFetchedSessionBranch(kiloSessionId: KiloSessionId, branch: string): void {
    const currentFetched = store.get(fetchedSessionDataAtom);
    if (!currentFetched || currentFetched.kiloSessionId !== kiloSessionId) return;
    if (currentFetched.gitBranch === branch) return;
    store.set(fetchedSessionDataAtom, { ...currentFetched, gitBranch: branch });
  }

  async function cancelQueuedMessage(messageId: string): Promise<{ dropped: boolean }> {
    if (!currentSession) return { dropped: false };
    // Delegate to the session: the cloud-agent transport calls the
    // `cancelQueuedMessage` tRPC mutation and the remote transport relays
    // `drop_queued_message`. A remote CLI_UPGRADE_REQUIRED rejection surfaces
    // to the caller verbatim; this path never falls back to `interrupt()`.
    return currentSession.cancelQueuedMessage(messageId);
  }

  function clearTranscript(): void {
    if (!currentSession) return;
    // Preparation attempts and commits are transcript rows: reset their
    // restoration state, empty both row sets, and clear them from the live
    // service state.
    transcriptRows.reset();
    currentSession.storage.clear();
    // Child hydration is keyed to the storage just emptied: a `ready` child,
    // a stored hydration error, and a page still in flight all describe rows
    // that are gone now. Retire them so every child sheet starts empty,
    // hydrates again on its next open, and a pre-clear page cannot replay its
    // rows back into the cleared transcript.
    resetChildSessionHydration();
    currentSession.state.clearCommits();
    currentSession.state.clearPreparationAttempts();
    store.set(preparationAttemptsAtom, []);
    store.set(commitsAtom, []);
    olderMessagesCursor = null;
    store.set(hasOlderMessagesAtom, false);
    // The cleared view holds nothing, so the omitted-history accounting starts
    // from zero exactly as a non-preserved `clearAllAtoms` does: a stale count
    // would keep the omitted banner up, and a stale initial-page baseline would
    // subtract the wrong contribution from the next first page.
    store.set(olderMessagesOmittedItemCountAtom, 0);
    initialPageOmittedItemCount = 0;
    // Reset the retained-history stack so a later `trimRetainedHistory`
    // cannot restore a pre-clear cursor.
    retainedHistoryStack = [];
    // Same idle reset as clearAllAtoms: an in-flight older-page fetch will
    // hit the generation guard and return without clearing these atoms.
    store.set(isLoadingOlderMessagesAtom, false);
    store.set(olderMessagesErrorAtom, null);
    olderMessagesInFlight = null;
    loadOlderGeneration += 1;
    store.set(transcriptClearedAtom, true);
    // Nothing stale is on screen any more: the user asked for an empty view.
    store.set(isRefreshingCachedTranscriptAtom, false);
    store.set(chatUIAtom, { shouldAutoScroll: true });
    setIndicator({
      type: 'info',
      message: TRANSCRIPT_CLEARED_INDICATOR,
      timestamp: Date.now(),
    });
  }

  async function answerQuestion(requestId: string, answers: string[][]): Promise<void> {
    if (currentSession) await currentSession.answer({ requestId, answers });
  }

  async function rejectQuestion(requestId: string): Promise<void> {
    if (currentSession) await currentSession.reject({ requestId });
  }

  async function respondToPermission(
    requestId: string,
    response: 'once' | 'always' | 'reject'
  ): Promise<void> {
    if (currentSession) await currentSession.respondToPermission({ requestId, response });
  }

  async function acceptSuggestion(requestId: string, index: number): Promise<void> {
    if (currentSession) await currentSession.acceptSuggestion({ requestId, index });
  }

  async function dismissSuggestion(requestId: string): Promise<void> {
    if (currentSession) await currentSession.dismissSuggestion({ requestId });
  }

  function clearFailedMessage(messageId: string, ownerSessionId?: KiloSessionId): void {
    // The re-send is awaited, so the user can switch sessions while it is in
    // flight. `activeSessionId` is then the switched-to session, and both the
    // in-memory record and the durable record belong to the session that owned
    // the row instead — the switched-to session must not have another
    // transcript's id applied to its state or atom.
    const owner = ownerSessionId ?? activeSessionId;
    if (owner === null) return;
    const ownerIsActive = owner === activeSessionId;
    if (ownerIsActive) {
      // The service reports when the pruned entry held the terminal error and
      // has undone it. That error reached `errorAtom` through `config.onError`,
      // which the service state cannot reach, so a retry that resolves the
      // failure must clear it here — the durable-seed path does the same.
      if (currentSession?.state.clearFailedMessage(messageId)) {
        store.set(errorAtom, null);
        store.set(failedHistoryKindAtom, null);
      }
      // A client-materialised row is a local ghost: the accepted re-send
      // supersedes its content and materialises its own row, so leaving the
      // original would render the prompt twice — once for the failed
      // submission and once for the retry. Delete it outright so it stays
      // gone across a relaunch. A confirmed row (`synthetic` undefined) is
      // server history and must be kept.
      const info = currentSession?.storage.getMessageInfo(messageId);
      if (info?.role === 'user' && info.synthetic === true) {
        currentSession?.storage.deleteMessage(messageId);
      }
      const next = new Map(store.get(pendingMessagesAtom));
      next.delete(messageId);
      store.set(pendingMessagesAtom, next);
    }
    // Remember the resolution for the owner's in-memory suppression: a failed
    // message id is final on the server, so any later `cloud.message.failed`
    // for it is the DO's stored-event replay and must not restore the footer
    // the user's retry cleared. The transcript also reads the record to keep a
    // replaced row hidden — an accepted retry of a failed assistant response
    // records the failed response and the delivered user row it re-sent.
    // Recording it under the owner — not only under the active session — is
    // what suppresses the replay when the user switches back before the
    // durable write below lands; that write is what keeps the clear across a
    // relaunch.
    resolvedFailuresForSession(owner).add(messageId);
    // The accepted resolution replaces the in-flight mark: one record per id,
    // and the resolved record is the one that survives a relaunch.
    unmarkMessageSuperseded(messageId, owner);
    config.persistResolvedDeliveryFailure?.(owner, messageId);
    // Only the active session's projection is on screen; a resolution recorded
    // for another session changes nothing a reader can see here, and the switch
    // back re-derives anyway.
    if (ownerIsActive) {
      store.set(
        resolvedDeliveryFailuresRevisionAtom,
        store.get(resolvedDeliveryFailuresRevisionAtom) + 1
      );
    }
  }

  async function createAndStart(input: PrepareInput): Promise<void> {
    try {
      const initialMessageId = input.initialMessageId ?? generateMessageId();
      const { cloudAgentSessionId, kiloSessionId } = await config.prepare({
        ...input,
        initialMessageId,
      });
      await config.initiate({ cloudAgentSessionId });
      store.set(sessionIdAtom, cloudAgentSessionId);
      await switchSession(kiloSessionId);
    } catch (err) {
      const detail = formatErrorDetail(err);
      setIndicator({
        type: 'error',
        message: detail.message,
        timestamp: Date.now(),
        code: detail.code,
        ...(detail.detail === undefined ? {} : { detail: detail.detail }),
      });
    }
  }

  function setRemoteModelOverride(override: RemoteModelOverride | null): void {
    store.set(remoteModelOverrideAtom, override);
  }

  function setCloudAgentModelOverride(override: CloudAgentModelOverride | null): void {
    store.set(cloudAgentModelOverrideAtom, override);
  }

  function retryRemoteModels(): void {
    currentSession?.retryRemoteModels();
  }

  function retryRemoteCommands(): void {
    currentSession?.retryRemoteCommands();
  }

  /**
   * Create a session beside the active one. The organization and the other
   * inheritance fields come from the active session's own row; a caller may
   * repeat that organization but not change it.
   */
  async function createRemoteSession(input?: CreateRemoteSessionInput): Promise<KiloSessionId> {
    if (!currentSession || activeSessionType !== 'remote') {
      throw new Error(REMOTE_SESSION_CREATION_NOT_SUPPORTED);
    }
    const fetched = store.get(fetchedSessionDataAtom);
    if (fetched?.kiloSessionId !== activeSessionId) {
      throw new Error(REMOTE_SESSION_CREATION_SCOPE_UNRESOLVED);
    }
    if (input?.orgId !== undefined && input.orgId !== fetched?.organizationId) {
      throw new Error(REMOTE_SESSION_ORGANIZATION_MISMATCH);
    }
    const selection = store.get(remoteModelOverrideAtom)?.selection ?? store.get(observedModelAtom);
    const inherited = computeCreateRemoteSessionInheritance({
      modelSelection: selection,
      sessionMode: store.get(sessionConfigAtom)?.mode,
      lastPromptMode,
      organizationId: fetched?.organizationId,
    });
    const agent = input?.agent ?? inherited.agent;
    const model = input?.model ?? inherited.model;
    const orgId = input?.orgId ?? inherited.orgId;
    const merged: CreateRemoteSessionInput = {
      ...(input?.mutationId !== undefined ? { mutationId: input.mutationId } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(orgId !== undefined ? { orgId } : {}),
      ...(input?.directory !== undefined ? { directory: input.directory } : {}),
      ...(input?.cloneFromKiloSessionId !== undefined
        ? { cloneFromKiloSessionId: input.cloneFromKiloSessionId }
        : {}),
      ...(input?.cloneUpToMessageId !== undefined
        ? { cloneUpToMessageId: input.cloneUpToMessageId }
        : {}),
    };
    const hasFields =
      merged.mutationId !== undefined ||
      merged.agent !== undefined ||
      merged.model !== undefined ||
      merged.orgId !== undefined ||
      merged.directory !== undefined ||
      merged.cloneFromKiloSessionId !== undefined ||
      merged.cloneUpToMessageId !== undefined;
    return currentSession.createRemoteSession(hasFields ? merged : undefined);
  }

  async function exitRemoteSession(): Promise<void> {
    if (!currentSession || activeSessionType !== 'remote') {
      throw new Error(REMOTE_SESSION_EXIT_NOT_SUPPORTED);
    }
    return currentSession.exitRemoteSession();
  }

  /**
   * Settles a failed send once its confirmed row lands. The transcript is the
   * only place the confirmation appears — a live `message.updated`, a page
   * load, or a cache restore all reach it — so that atom is the one seam that
   * covers every arrival path. The listener returns immediately unless the
   * active session still has a send whose outcome is unknown, so a healthy
   * transcript pays one map lookup per change.
   */
  const unsubDeliveredFailedPrompt = store.sub(messagesListAtom, () => {
    const sessionId = activeSessionId;
    if (sessionId === null) return;
    settleDeliveredFailedPrompt(sessionId);
  });

  function destroy(): void {
    unsubDeliveredFailedPrompt();
    stopCachedPageSubscription();
    cacheActiveSessionPage();
    for (const cleanup of metadataRecoveryCleanups) cleanup();
    metadataRecoveryCleanups = [];
    resetChildSessionHydration();
    switchGeneration += 1;
    for (const timer of spawnedRetryTimers.values()) clearTimeout(timer);
    spawnedRetryTimers.clear();
    spawnedSessions.clear();
    stateUnsub?.();
    stateUnsub = null;
    currentSession?.destroy();
    currentSession = null;
    if (indicatorTimer !== null) {
      clearTimeout(indicatorTimer);
      indicatorTimer = null;
    }
    clearAllAtoms();
    remoteOptimisticIds.clear();
    resolvedDeliveryFailuresBySession.clear();
    supersededInFlightBySession.clear();
    failedPromptBySession.clear();
    pendingConfirmationBySession.clear();
    commandReceiptsAwaitingResponse.clear();
    deniedSessionIds.clear();
    activeSessionId = null;
    activeSessionType = null;
    store.set(
      resolvedDeliveryFailuresRevisionAtom,
      store.get(resolvedDeliveryFailuresRevisionAtom) + 1
    );
    store.set(supersededInFlightRevisionAtom, store.get(supersededInFlightRevisionAtom) + 1);
  }

  return {
    switchSession,
    noteSpawnedSession: (kiloSessionId: KiloSessionId) => {
      const options = config.spawnedSessionOpen;
      if (options === undefined) return;
      const now = Date.now();
      for (const [id, spawned] of spawnedSessions) {
        if (now - spawned.spawnedAt > options.graceMs) spawnedSessions.delete(id);
      }
      spawnedSessions.set(kiloSessionId, { attempts: 0, spawnedAt: now });
    },
    hydrateChildSession,
    loadOlderChildMessages,
    loadOlderMessages,
    trimRetainedHistory,
    updateFetchedAssociatedPr,
    updateFetchedSessionBranch,
    send,
    setRemoteModelOverride,
    setCloudAgentModelOverride,
    retryRemoteModels,
    retryRemoteCommands,
    retryBackgroundActivity: () => currentSession?.retryBackgroundActivity?.(),
    refreshBackgroundActivity: () => currentSession?.refreshBackgroundActivity?.(),
    createRemoteSession,
    exitRemoteSession,
    interrupt,
    cancelQueuedMessage,
    clearTranscript,
    answerQuestion,
    rejectQuestion,
    respondToPermission,
    acceptSuggestion,
    dismissSuggestion,
    clearFailedMessage,
    markMessageSuperseded,
    unmarkMessageSuperseded,
    createAndStart,
    clearError: () => {
      store.set(errorAtom, null);
      store.set(failedHistoryKindAtom, null);
      setIndicator(null);
    },
    destroy,
    atoms: {
      isStreaming: isStreamingAtom,
      isLoading: isLoadingAtom,
      isRefreshingCachedTranscript: isRefreshingCachedTranscriptAtom,
      cachedTranscriptSessionId: cachedTranscriptSessionIdAtom,
      isReplayingLiveHistory: isReplayingLiveHistoryAtom,
      isReadOnly: isReadOnlyAtom,
      supportsAttachments: supportsAttachmentsAtom,
      activeSessionType: activeSessionTypeAtom,
      remoteModelState: remoteModelStateAtom,
      remoteCommandState: remoteCommandStateAtom,
      observedModel: observedModelAtom,
      remoteModelOverride: remoteModelOverrideAtom,
      cloudAgentModelOverride: cloudAgentModelOverrideAtom,
      canSend: canSendAtom,
      canInterrupt: canInterruptAtom,
      statusIndicator: statusIndicatorAtom,
      error: errorAtom,
      question: questionAtom,
      sessionInfo: sessionInfoAtom,
      sessionId: sessionIdAtom,
      activity: activityAtom,
      agentStatus: agentStatusAtom,
      cloudStatus: cloudStatusAtom,
      setupLog: setupLogAtom,
      preparationAttempts: preparationAttemptsAtom,
      commits: commitsAtom,
      sessionConfig: sessionConfigAtom,
      sessionType: sessionTypeAtom,
      chatUI: chatUIAtom,
      activeQuestion: activeQuestionAtom,
      permission: permissionAtom,
      activePermission: activePermissionAtom,
      pendingQuestions: pendingQuestionsAtom,
      backgroundActivity: backgroundActivityAtom,
      agentBoard: agentBoardAtom,
      pendingPermissions: pendingPermissionsAtom,
      unreadableQuestions: unreadableQuestionsAtom,
      unreadablePermissions: unreadablePermissionsAtom,
      suggestion: suggestionAtom,
      activeSuggestion: activeSuggestionAtom,
      pendingMessages: pendingMessagesAtom,
      sendingMessageIds: sendingMessageIdsAtom,
      failedPrompt: failedPromptAtom,
      billingFailure: billingFailureAtom,
      deliveredFailedPrompt: deliveredFailedPromptAtom,
      fetchedSessionData: fetchedSessionDataAtom,
      availableCommands: availableCommandsAtom,
      availableCommandsCatalogStatus: availableCommandsCatalogStatusAtom,
      worktreeChangesRefresh: worktreeChangesRefreshAtom,
      workspaceArtifactsRefresh: workspaceArtifactsRefreshAtom,
      messagesList: messagesListAtom,
      staticMessages: staticMessagesAtom,
      dynamicMessages: dynamicMessagesAtom,
      totalCost: totalCostAtom,
      contextUsage: contextUsageAtom,
      childMessages: childMessagesAtom,
      childSessionStatus: childSessionStatusAtom,
      childSessionHydrationState: childSessionHydrationStateAtom,
      childSessionError: childSessionErrorAtom,
      failedHistoryKind: failedHistoryKindAtom,
      hasOlderMessages: hasOlderMessagesAtom,
      isLoadingOlderMessages: isLoadingOlderMessagesAtom,
      olderMessagesError: olderMessagesErrorAtom,
      olderMessagesOmittedItemCount: olderMessagesOmittedItemCountAtom,
      transcriptCleared: transcriptClearedAtom,
      resolvedDeliveryFailures: resolvedDeliveryFailuresAtom,
      supersededInFlightMessageIds: supersededInFlightMessageIdsAtom,
    },
  };
}

export { CLI_MODEL_ID, cliModelLabel, createSessionManager, formatError, formatErrorDetail };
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
};

export type { FetchedSessionData, AssociatedPrData } from './types';

export type { CreateRemoteSessionInput } from './transport';
