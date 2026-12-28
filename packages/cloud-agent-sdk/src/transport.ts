/**
 * Transport interface — abstracts the connection between event sources and processors.
 *
 * Each transport is the single source of truth for what it can do.
 * Command methods are optional — present only on interactive transports.
 */
import type { ChatEvent, ServiceEvent } from './normalizer';
import type { CloudAgentAttachments } from '@kilocode/app-shared/cloud-agent';
import type {
  CloudAgentSessionId,
  KiloSessionId,
  SendMessagePayload,
  SessionSnapshot,
} from './types';
import type { ModelRef, RemoteModelOverride } from './remote-model-catalog';

/**
 * Optional inheritance fields for `create_session` wire data (Decision 5).
 * Defined once and reused at every hop: manager → session → transport →
 * connection-scoped spawn helper.
 */
type CreateRemoteSessionInput = {
  /**
   * Stable key for a caller retry of the same create intent. Both create
   * paths derive distinct durable wire identities from it (`${key}:ext`,
   * `${key}:bare`), so the key is at most
   * `MAX_CREATE_SESSION_MUTATION_ID_LENGTH` characters; a longer key fails the
   * create with a clear error before any wire traffic.
   */
  mutationId?: string;
  agent?: string;
  model?: {
    providerID: string;
    modelID: string;
    variant?: string;
  };
  orgId?: string;
  /** Launch directory for the new remote session (`create_session` wire data). */
  directory?: string;
  /**
   * Kilo session id to clone from. Old clients omit it; producer must omit
   * it when the instance lacks sessionClone.
   */
  cloneFromKiloSessionId?: string;
  /**
   * Inclusive cut for the clone ("Fork from here"). Only valid with
   * `cloneFromKiloSessionId`; producer must omit it when the instance lacks
   * sessionCloneAtMessage.
   */
  cloneUpToMessageId?: string;
};

/**
 * Ready-to-render file part for a remote-CLI `send_message` call. Distinct
 * from the cloud-only `attachments` field on {@link TransportSendInput}:
 * the remote CLI fetches these from the `url` and classifies them by
 * their `mime` (which the caller derives from the validated extension).
 * `filename` is the original picker filename, NOT the server-issued
 * R2 key — the CLI uses it for display and file-system materialization.
 *
 * Deliberately the minimum the CLI needs: `id` / `sessionID` / `messageID`
 * are not part of the send payload because the CLI assigns them when it
 * materializes the user message.
 */
type RemoteAttachmentPart = {
  type: 'file';
  mime: string;
  filename: string;
  url: string;
};

type CloudAgentStreamTicket = {
  ticket: string;
  /** Unix timestamp in seconds when the ticket expires. */
  expiresAt?: number | undefined;
};

type CloudAgentStreamTicketResult = string | CloudAgentStreamTicket;

/** Sink callbacks that a transport pushes typed events into. */
type TransportSink = {
  onChatEvent: (event: ChatEvent) => void;
  onServiceEvent: (event: ServiceEvent) => void;
  /**
   * Optional batch boundary for a stored-message or multi-event replay. The
   * session wires this to its storage so derived atoms recompute once per
   * replay instead of once per event.
   */
  batch?: <T>(fn: () => T) => T;
  onReplayStarted?: () => void;
  onReplayCanceled?: () => void;
  /**
   * Fired once a connect/reconnect cycle has finished replaying history and
   * has switched to delivering live events. Lets consumers distinguish a
   * historical `message.updated` (replayed from a snapshot, may be stale)
   * from a live one (happened just now, authoritative).
   */
  onReplayComplete?: () => void;
};

/**
 * Discriminated send payload — free-text prompt or structured slash command.
 *
 * Cloud Agent sessions send both variants through `CloudAgentApi.send`, backed
 * by the worker's `sendMessageV2` tRPC mutation. Remote CLI sessions route
 * prompts through WebSocket `send_message` and commands through `send_command`.
 */
type SendPromptPayload = {
  type: 'prompt';
  prompt: string;
  mode?: string;
  model?: ModelRef;
  variant?: string;
};
type SendCommandPayload = {
  type: 'command';
  command: string;
  /** Verbatim args after the command name; kilo expands $1/$2/$ARGUMENTS. */
  arguments: string;
  mode?: string;
  model?: ModelRef;
  variant?: string;
};
type TransportSendPayload = SendPromptPayload | SendCommandPayload;

type CloudAgentPromptPayload = Extract<SendMessagePayload, { type: 'prompt' }>;
type CloudAgentCommandPayload = Extract<SendMessagePayload, { type: 'command' }>;
/** The wire name for `types.ts`'s `SendMessagePayload`. */
type CloudAgentSendPayload = SendMessagePayload;

type TransportSendInput = {
  payload: TransportSendPayload;
  messageId?: string | undefined;
  attachments?: CloudAgentAttachments | undefined;
  remoteModelOverride?: RemoteModelOverride | undefined;
  /**
   * Ready file parts to append to the remote CLI's `send_message` `parts`
   * array (after the text part). Distinct from the cloud-only `attachments`
   * field: only the remote CLI transport forwards them, and only for `remote`
   * sessions whose CLI has not reported `capabilities.attachments: false`
   * (unknown capabilities are optimistic). `SessionManager.send` rejects them
   * with a typed error before they reach a transport for non-remote/read-only
   * sessions, a CLI that reported `attachments: false`, and consumers without
   * `supportsRemoteAttachmentParts`.
   */
  attachmentParts?: RemoteAttachmentPart[] | undefined;
};

/** Lifecycle interface for a transport. */
type Transport = {
  connect(): void;
  disconnect(): void;
  destroy(): void;

  send?: (payload: TransportSendInput) => Promise<unknown>;
  canSend?: () => boolean;
  retryRemoteModels?: () => void;
  /** Re-discover the remote slash command catalog for the current owner. No-op when no owner is known or a request is already in flight. */
  retryRemoteCommands?: () => void;
  retryBackgroundActivity?: () => void;
  /**
   * The pushed background-activity state changed: read the wrapper inventory
   * now. The push owner decides when a read happens; the transport only
   * coalesces it with its own reader.
   */
  refreshBackgroundActivity?: () => void;
  /**
   * Ask the currently connected CLI owner to create a new remote session and
   * return its branded `KiloSessionId`. Session-scoped: the current Kilo
   * sessionId is sent so the CLI can select the workspace, and an expected owner
   * connectionId fences the request to the active CLI. Optional inheritance
   * fields ride `protocolVersion: 1`; on a delivered `invalid create_session
   * command` the transport retries once with bare `{protocolVersion: 1}`
   * (old-CLI degradation) only when no clone id is present. A clone id never
   * bare-retries, because a bare retry would create a fresh session. Other
   * failures are hard rejects. The caller does NOT switch the active session
   * as a side effect.
   */
  createSession?: (input?: CreateRemoteSessionInput) => Promise<KiloSessionId>;
  exitSession?: () => Promise<void>;
  interrupt?: () => Promise<unknown>;
  /**
   * Drop one queued (not yet accepted) message by its client message id. The
   * remote CLI transport relays `drop_queued_message`; the cloud-agent transport
   * calls the `cancelQueuedMessage` tRPC mutation. Old remotes reject the drop
   * with CLI_UPGRADE_REQUIRED.
   */
  dropQueuedMessage?: (messageId: string) => Promise<{ dropped: boolean }>;
  answer?: (payload: { requestId: string; answers: string[][] }) => Promise<unknown>;
  reject?: (payload: { requestId: string }) => Promise<unknown>;
  respondToPermission?: (payload: {
    requestId: string;
    response: 'once' | 'always' | 'reject';
  }) => Promise<unknown>;
  /** Accept a `suggest` tool action. Requires Kilo CLI >= v7.2.7 on the remote side. */
  acceptSuggestion?: (payload: { requestId: string; index: number }) => Promise<unknown>;
  /** Dismiss a `suggest` tool request. Requires Kilo CLI >= v7.2.7 on the remote side. */
  dismissSuggestion?: (payload: { requestId: string }) => Promise<unknown>;
  /**
   * Seed native part positions from a history page fetched outside the
   * transport, such as a child session page, so later live deltas for a
   * message that is still streaming continue after its stored parts.
   */
  observeProjected?: (messages: SessionSnapshot['messages']) => void;
};

/** Factory signature — creates a transport wired to the given sink. */
type TransportFactory = (sink: TransportSink) => Transport;

/**
 * Bundle of tRPC-backed cloud agent operations.
 * Session-independent — the transport binds it to a specific session
 * by closing over the cloudAgentSessionId.
 */
type CloudAgentApi = {
  getBackgroundActivity?: (payload: {
    sessionId: CloudAgentSessionId;
    signal?: AbortSignal;
  }) => Promise<unknown>;
  getAgentBoard?: (payload: {
    sessionId: CloudAgentSessionId;
    signal?: AbortSignal;
  }) => Promise<unknown>;
  send: (payload: {
    sessionId: CloudAgentSessionId;
    payload: CloudAgentSendPayload;
    /**
     * Durable user-message identity minted by the caller. The Cloud Agent
     * replays a repeated id instead of admitting a second turn, so it must be
     * the same value on a retry of the same turn.
     */
    messageId: string;
    attachments?: CloudAgentAttachments;
  }) => Promise<unknown>;
  interrupt: (payload: { sessionId: CloudAgentSessionId }) => Promise<unknown>;
  /**
   * Cancel one queued message by id (cloud-agent branch of
   * `dropQueuedMessage`). Optional so legacy providers that predate the
   * mutation keep compiling; the transport surfaces a clear error when absent.
   */
  cancelQueuedMessage?: (payload: {
    sessionId: CloudAgentSessionId;
    messageId: string;
  }) => Promise<{ dropped: boolean }>;
  answer: (payload: {
    sessionId: CloudAgentSessionId;
    requestId: string;
    answers: string[][];
  }) => Promise<unknown>;
  reject: (payload: { sessionId: CloudAgentSessionId; requestId: string }) => Promise<unknown>;
  respondToPermission: (payload: {
    sessionId: CloudAgentSessionId;
    requestId: string;
    response: 'once' | 'always' | 'reject';
  }) => Promise<unknown>;
};

export type {
  CloudAgentApi,
  CloudAgentCommandPayload,
  CloudAgentPromptPayload,
  CloudAgentSendPayload,
  CloudAgentStreamTicket,
  CloudAgentStreamTicketResult,
  CreateRemoteSessionInput,
  RemoteAttachmentPart,
  TransportFactory,
  TransportSink,
  Transport,
  TransportSendInput,
  TransportSendPayload,
  SendPromptPayload,
  SendCommandPayload,
};
