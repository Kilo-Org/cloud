import { createStore, atom } from 'jotai';
import {
  cliModelLabel,
  createSessionManager,
  formatError,
  INTERRUPT_ABORT_SUPPRESSION_MS,
  type CreateSessionManagerConfig,
  type SessionManagerConfig,
  type StoredMessage,
  type SnapshotHistoryFailure,
} from './session-manager';
import type { FetchedSessionData, AssociatedPrData } from './types';
import {
  createCloudAgentSession,
  REMOTE_SESSION_EXIT_NOT_SUPPORTED,
  REMOTE_SESSION_CREATION_NOT_SUPPORTED,
  REMOTE_SESSION_CREATION_SCOPE_UNRESOLVED,
  REMOTE_SESSION_ORGANIZATION_MISMATCH,
} from './session';
import type {
  CloudAgentSession,
  CloudAgentSessionSendInput,
  CloudAgentSessionAnswerInput,
  CloudAgentSessionRejectInput,
  CloudAgentSessionRespondToPermissionInput,
  CloudAgentSessionAcceptSuggestionInput,
  CloudAgentSessionDismissSuggestionInput,
} from './session';
import type { JotaiSessionStorage } from './storage/jotai';
import { createChatProcessor } from './chat-processor';
import { sessionSnapshotFailureMessage, type SessionSnapshotFailure } from './snapshot-page';
import { readKilo2Messages } from './kilo2-source-messages';
import { createServiceState } from './service-state';
import type {
  AssistantMessage,
  UserMessage,
  TextPart,
  Part,
  ToolPart,
} from '@kilocode/app-shared/opencode';
import { kiloId, cloudAgentId, stubUserMessage, stubTextPart, makeSnapshot } from './test-helpers';
import type {
  AgentStatus,
  CloudStatus,
  FilePart,
  CachedSessionSnapshotPage,
  KiloSessionId,
  MessageDeliveryState,
  PreparationAttempt,
  ResolvedSession,
  SessionActivity,
  SessionCommit,
  SessionInfo,
  SessionSnapshotPage,
  SessionSnapshotPageOutcome,
  UnreadableQuestionState,
  UnreadablePermissionState,
} from './types';
import type { RemoteModelState } from './remote-model-catalog';
import type { RemoteCommandState } from './remote-command-catalog';
import type { RemoteAttachmentPart } from './transport';
import type { NormalizedEvent } from './normalizer';

/** ES2022-safe deferred: this package's `lib` target predates `Promise.withResolvers`. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type MockSession = Omit<
  jest.Mocked<CloudAgentSession>,
  | 'state'
  | 'storage'
  | 'send'
  | 'interrupt'
  | 'cancelQueuedMessage'
  | 'answer'
  | 'reject'
  | 'respondToPermission'
  | 'acceptSuggestion'
  | 'dismissSuggestion'
  | 'exitRemoteSession'
> & {
  state: jest.Mocked<CloudAgentSession['state']>;
  storage: JotaiSessionStorage | null;
  send: jest.Mock<Promise<unknown>, [CloudAgentSessionSendInput]>;
  interrupt: jest.Mock<Promise<unknown>, []>;
  cancelQueuedMessage: jest.Mock<Promise<unknown>, [string]>;
  answer: jest.Mock<Promise<unknown>, [CloudAgentSessionAnswerInput]>;
  reject: jest.Mock<Promise<unknown>, [CloudAgentSessionRejectInput]>;
  respondToPermission: jest.Mock<Promise<unknown>, [CloudAgentSessionRespondToPermissionInput]>;
  acceptSuggestion: jest.Mock<Promise<unknown>, [CloudAgentSessionAcceptSuggestionInput]>;
  dismissSuggestion: jest.Mock<Promise<unknown>, [CloudAgentSessionDismissSuggestionInput]>;
  exitRemoteSession: jest.Mock<Promise<void>, []>;
};

const mockSession = {
  connect: jest.fn(),
  disconnect: jest.fn(),
  destroy: jest.fn(),
  send: jest.fn(),
  interrupt: jest.fn(),
  cancelQueuedMessage: jest.fn(),
  answer: jest.fn(),
  reject: jest.fn(),
  respondToPermission: jest.fn(),
  acceptSuggestion: jest.fn(),
  dismissSuggestion: jest.fn(),
  retryRemoteModels: jest.fn(),
  retryRemoteCommands: jest.fn(),
  observeProjected: jest.fn(),
  createRemoteSession: jest.fn(() => Promise.resolve(kiloId('ses_12345678901234567890123456'))),
  exitRemoteSession: jest.fn(() => Promise.resolve()),
  canSend: true,
  canInterrupt: true,
  state: {
    subscribe: jest.fn(callback => {
      callback();
      return () => {};
    }),
    getActivity: jest.fn((): SessionActivity => ({ type: 'idle' })),
    getStatus: jest.fn<AgentStatus, []>(() => ({ type: 'idle' })),
    getCloudStatus: jest.fn<CloudStatus | null, []>(() => null),
    getSetupLog: jest.fn<readonly string[], []>(() => []),
    getPreparationAttempts: jest.fn<readonly PreparationAttempt[], []>(() => []),
    getCommits: jest.fn(() => []),
    clearCommits: jest.fn(),
    clearPreparationAttempts: jest.fn(),
    getQuestion: jest.fn(() => null),
    getSessionInfo: jest.fn(() => null),
    getPermission: jest.fn(() => null),
    getUnreadableQuestions: jest.fn<readonly UnreadableQuestionState[], []>(() => []),
    getUnreadablePermissions: jest.fn<readonly UnreadablePermissionState[], []>(() => []),
    getSuggestion: jest.fn(() => null),
    getPendingMessages: jest.fn<ReadonlyMap<string, MessageDeliveryState>, []>(() => new Map()),
    clearFailedMessage: jest.fn(),
  },
  storage: null as JotaiSessionStorage | null,
} as unknown as MockSession;

const mockSessionCallbacks: {
  onSessionCreated?: (info: SessionInfo) => void;
  onSessionUpdated?: (info: SessionInfo) => void;
  onReplayComplete?: () => void;

  onQuestionAsked?: (...args: unknown[]) => void;
  onQuestionResolved?: (...args: unknown[]) => void;
  onPermissionAsked?: (...args: unknown[]) => void;
  onPermissionResolved?: (...args: unknown[]) => void;
  onSuggestionAsked?: (...args: unknown[]) => void;
  onSuggestionResolved?: (...args: unknown[]) => void;
  onResolved?: (resolved: ResolvedSession) => void;
  onRemoteModelStateChange?: (state: RemoteModelState) => void;
  onRemoteCommandStateChange?: (state: RemoteCommandState) => void;
  onCliCapabilitiesReported?: (capabilities: { attachments?: boolean } | undefined) => void;
  onComposerCapabilityChange?: () => void;
  onEvent?: (event: NormalizedEvent) => void;
  onMessageQueued?: (messageId: string) => void;
  onMessageCompleted?: (messageId: string) => void;
  onMessageFailed?: (
    messageId: string,
    state: Extract<MessageDeliveryState, { status: 'failed' }>
  ) => void;
  onError?: (message: string, failure?: SessionSnapshotFailure) => void;
  onChildSessionError?: (sessionId: string, message: string) => void;
} = {};

let latestStorage: JotaiSessionStorage | null = null;

jest.mock('./session', () => ({
  REMOTE_SESSION_EXIT_NOT_SUPPORTED: 'Remote session exit is not supported for the current session',
  REMOTE_SESSION_CREATION_NOT_SUPPORTED:
    'Remote session creation is not supported for the current session',
  REMOTE_SESSION_CREATION_SCOPE_UNRESOLVED: 'This session is still loading. Try again in a moment.',
  REMOTE_SESSION_ORGANIZATION_MISMATCH:
    "A new session stays in this session's organization. Switch organization first.",
  createCloudAgentSession: jest.fn(
    (sessionConfig: {
      kiloSessionId: string;
      storage: JotaiSessionStorage;
      onSessionCreated?: (info: SessionInfo) => void;
      onSessionUpdated?: (info: SessionInfo) => void;
      onReplayComplete?: () => void;

      onQuestionAsked?: (...args: unknown[]) => void;
      onQuestionResolved?: (...args: unknown[]) => void;
      onPermissionAsked?: (...args: unknown[]) => void;
      onPermissionResolved?: (...args: unknown[]) => void;
      onSuggestionAsked?: (...args: unknown[]) => void;
      onSuggestionResolved?: (...args: unknown[]) => void;
      onResolved?: (resolved: ResolvedSession) => void;
      onRemoteModelStateChange?: (state: RemoteModelState) => void;
      onRemoteCommandStateChange?: (state: RemoteCommandState) => void;
      onCliCapabilitiesReported?: (capabilities: { attachments?: boolean } | undefined) => void;
      onComposerCapabilityChange?: () => void;
      onEvent?: (event: NormalizedEvent) => void;
      onMessageQueued?: (messageId: string) => void;
      onMessageCompleted?: (messageId: string) => void;
      onMessageFailed?: (
        messageId: string,
        state: Extract<MessageDeliveryState, { status: 'failed' }>
      ) => void;
      onError?: (message: string, failure?: SessionSnapshotFailure) => void;
      onChildSessionError?: (sessionId: string, message: string) => void;
      transport?: {
        userWebConnection?: unknown;
        fetchSnapshotPage?: (
          kiloSessionId: string,
          options: { cursor?: string }
        ) => Promise<SessionSnapshotPageOutcome | null>;
        onInitialPageLoaded?: (page: unknown) => void;
      };
    }) => {
      latestStorage = sessionConfig.storage;
      mockSession.storage = sessionConfig.storage;
      // Capture the onSessionCreated callback and fire it when connect() is called,
      // simulating what the real session does after connecting and replaying the snapshot.
      mockSession.connect.mockImplementation(() => {
        sessionConfig.onResolved?.({
          type: 'cloud-agent',
          kiloSessionId: kiloId(sessionConfig.kiloSessionId),
          cloudAgentSessionId: cloudAgentId('agent-1'),
        });
        // Simulate the transport's initial bounded read so the manager's
        // pagination state is populated. The real transport would call
        // `fetchSnapshotPage` and then `onInitialPageLoaded` with the page,
        // or surface a typed failure via `onError`.
        const transport = sessionConfig.transport;
        if (transport?.fetchSnapshotPage) {
          void Promise.resolve(transport.fetchSnapshotPage(sessionConfig.kiloSessionId, {})).then(
            page => {
              if (page && typeof page === 'object' && 'kind' in page) {
                if (page.kind === 'success' && transport.onInitialPageLoaded) {
                  transport.onInitialPageLoaded(page);
                } else if (page.kind !== 'success' && sessionConfig.onError) {
                  // Mirror the real transport's typed-failure handling:
                  // it surfaces a stable error message plus the typed
                  // failure via the manager's `onError` channel so the
                  // standard session-error UI shows the failure.
                  const failure = sessionSnapshotFailureMessage(page.kind);
                  sessionConfig.onError(failure.message, failure);
                }
              }
            }
          );
        }
        sessionConfig.onSessionCreated?.({ id: sessionConfig.kiloSessionId });
      });
      mockSessionCallbacks.onSessionCreated = sessionConfig.onSessionCreated;
      mockSessionCallbacks.onSessionUpdated = sessionConfig.onSessionUpdated;
      mockSessionCallbacks.onReplayComplete = sessionConfig.onReplayComplete;
      mockSessionCallbacks.onQuestionAsked = sessionConfig.onQuestionAsked;
      mockSessionCallbacks.onQuestionResolved = sessionConfig.onQuestionResolved;
      mockSessionCallbacks.onPermissionAsked = sessionConfig.onPermissionAsked;
      mockSessionCallbacks.onPermissionResolved = sessionConfig.onPermissionResolved;
      mockSessionCallbacks.onSuggestionAsked = sessionConfig.onSuggestionAsked;
      mockSessionCallbacks.onSuggestionResolved = sessionConfig.onSuggestionResolved;
      mockSessionCallbacks.onResolved = sessionConfig.onResolved;
      mockSessionCallbacks.onRemoteModelStateChange = sessionConfig.onRemoteModelStateChange;
      mockSessionCallbacks.onRemoteCommandStateChange = sessionConfig.onRemoteCommandStateChange;
      mockSessionCallbacks.onComposerCapabilityChange = sessionConfig.onComposerCapabilityChange;
      mockSessionCallbacks.onCliCapabilitiesReported = sessionConfig.onCliCapabilitiesReported;
      mockSessionCallbacks.onEvent = sessionConfig.onEvent;
      mockSessionCallbacks.onMessageQueued = sessionConfig.onMessageQueued;
      mockSessionCallbacks.onMessageCompleted = sessionConfig.onMessageCompleted;
      mockSessionCallbacks.onMessageFailed = sessionConfig.onMessageFailed;
      mockSessionCallbacks.onError = sessionConfig.onError;
      mockSessionCallbacks.onChildSessionError = sessionConfig.onChildSessionError;
      return mockSession;
    }
  ),
}));

const defaultFetchedSession = {
  kiloSessionId: kiloId('ses-1'),
  cloudAgentSessionId: cloudAgentId('agent-1'),
  title: 'Test Session',
  organizationId: null,
  gitUrl: 'https://github.com/test/repo.git',
  gitBranch: 'main',
  mode: 'code',
  model: 'claude-3-5-sonnet',
  variant: null,
  repository: 'test/repo',
  isInitiated: true,
  isPreparingAsync: false,
  prompt: 'Initial prompt',
  initialMessageId: 'msg_0123456789abcdefghijklmnop',
  associatedPr: null,
} satisfies FetchedSessionData;

const remoteCatalog = {
  protocolVersion: 1,
  providers: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      models: [
        {
          id: 'claude-sonnet-4',
          name: 'Claude Sonnet 4',
          variants: ['high'],
          capabilities: { attachment: true, reasoning: true },
          limits: { context: 200_000, output: 64_000 },
        },
      ],
    },
  ],
  truncated: false,
} satisfies NonNullable<RemoteModelState['catalog']>;

function createMockConfig(overrides: Partial<SessionManagerConfig> = {}): SessionManagerConfig {
  return {
    store: createStore(),
    // The canonical remote-attachment consumer: it can materialize presigned
    // GET parts and send them as `attachmentParts`, so the
    // `supportsAttachments` gate is optimistic for remote sessions. Tests that
    // model a consumer without that path (web) override it to `false`.
    supportsRemoteAttachmentParts: true,
    userWebConnection: { marker: 'test-user-web-connection' } as never,
    resolveSession: jest.fn().mockResolvedValue({
      type: 'cloud-agent',
      kiloSessionId: kiloId('ses-1'),
      cloudAgentSessionId: cloudAgentId('agent-1'),
    }),
    getTicket: jest.fn().mockResolvedValue('ticket-123'),
    fetchSnapshot: jest.fn().mockResolvedValue({ info: {}, messages: [] }),
    api: {
      send: jest.fn().mockResolvedValue({}),
      interrupt: jest.fn().mockResolvedValue({}),
      answer: jest.fn().mockResolvedValue({}),
      reject: jest.fn().mockResolvedValue({}),
      respondToPermission: jest.fn().mockResolvedValue({}),
    },
    prepare: jest.fn().mockResolvedValue({
      cloudAgentSessionId: cloudAgentId('agent-new'),
      kiloSessionId: kiloId('ses-new'),
    }),
    initiate: jest.fn().mockResolvedValue({}),
    fetchSession: jest.fn().mockResolvedValue(defaultFetchedSession),
    ...overrides,
  };
}

function atomValue<T>(store: ReturnType<typeof createStore>, atom: { read: unknown }): T {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return store.get(atom as any) as T;
}

function createStoredMessage(
  messageId: string,
  sessionID: string,
  role: 'user' | 'assistant',
  created = 1
): StoredMessage {
  const info: UserMessage | AssistantMessage =
    role === 'user'
      ? stubUserMessage({
          id: messageId,
          sessionID,
          time: { created },
          agent: 'test-agent',
          model: { providerID: 'test-provider', modelID: 'test-model' },
        })
      : {
          id: messageId,
          sessionID,
          role: 'assistant',
          time: { created },
          parentID: 'msg-parent',
          modelID: 'test-model',
          providerID: 'test-provider',
          mode: 'code',
          agent: 'test-agent',
          path: { cwd: '/', root: '/' },
          cost: 1,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        };

  return {
    info,
    parts: [],
  };
}

function createStoredAssistantMessage(
  messageId: string,
  sessionID: string,
  overrides: Partial<AssistantMessage> = {}
): StoredMessage {
  return {
    info: {
      id: messageId,
      sessionID,
      role: 'assistant',
      time: { created: 1 },
      parentID: 'msg-parent',
      modelID: 'anthropic/claude-sonnet-4',
      providerID: 'kilo',
      mode: 'code',
      agent: 'test-agent',
      path: { cwd: '/', root: '/' },
      cost: 1,
      tokens: {
        input: 10,
        output: 1,
        reasoning: 2,
        cache: { read: 3, write: 4 },
      },
      ...overrides,
    },
    parts: [],
  };
}

const PENDING_CONFIRMS_CAP = 20;

describe('createSessionManager', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockSession.connect.mockClear();
    mockSession.disconnect.mockClear();
    mockSession.destroy.mockClear();
    mockSession.send.mockClear();
    mockSession.interrupt.mockClear();
    mockSession.interrupt.mockResolvedValue({});
    mockSession.cancelQueuedMessage.mockClear();
    mockSession.cancelQueuedMessage.mockResolvedValue(undefined);
    mockSession.createRemoteSession.mockClear();
    mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_12345678901234567890123456'));
    mockSession.exitRemoteSession.mockClear();
    mockSession.exitRemoteSession.mockResolvedValue();
    mockSession.respondToPermission.mockClear();
    mockSession.observeProjected.mockClear();
    mockSession.canSend = true;
    mockSession.canInterrupt = true;
    mockSession.state.subscribe.mockImplementation(callback => {
      callback();
      return () => {};
    });
    mockSession.state.getStatus.mockReturnValue({ type: 'idle' });
    mockSession.state.getCloudStatus.mockReturnValue(null);
    mockSession.state.getSetupLog.mockReturnValue([]);
    mockSession.state.getPreparationAttempts.mockReturnValue([]);
    mockSession.state.getPendingMessages.mockReturnValue(new Map());
    mockSession.state.getActivity.mockReturnValue({ type: 'idle' });
    mockSession.storage = latestStorage;
    latestStorage = null;
    mockSessionCallbacks.onQuestionAsked = undefined;
    mockSessionCallbacks.onQuestionResolved = undefined;
    mockSessionCallbacks.onPermissionAsked = undefined;
    mockSessionCallbacks.onPermissionResolved = undefined;
    mockSessionCallbacks.onSessionCreated = undefined;
    mockSessionCallbacks.onSessionUpdated = undefined;
    mockSessionCallbacks.onReplayComplete = undefined;
    mockSessionCallbacks.onResolved = undefined;
    mockSessionCallbacks.onRemoteModelStateChange = undefined;
    mockSessionCallbacks.onComposerCapabilityChange = undefined;
    mockSessionCallbacks.onCliCapabilitiesReported = undefined;
    mockSessionCallbacks.onEvent = undefined;
    mockSessionCallbacks.onMessageQueued = undefined;
    mockSessionCallbacks.onMessageCompleted = undefined;
    mockSessionCallbacks.onMessageFailed = undefined;
    mockSessionCallbacks.onError = undefined;
    mockSessionCallbacks.onChildSessionError = undefined;
  });

  describe('worktreeChangesRefresh', () => {
    const ready = {
      type: 'worktree.changes.ready',
      cloudSessionId: 'agent-1',
      revision: 2,
    } satisfies NormalizedEvent;
    const connected = {
      type: 'connected',
      cloudSessionId: 'agent-1',
      sessionStatus: { type: 'idle' },
    } satisfies NormalizedEvent;

    it('publishes ready revisions and every idle connected event without changing chat state', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const { store } = config;
      expect(store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
      await mgr.switchSession(kiloId('ses-1'));
      expect(store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
      const state = {
        activity: store.get(mgr.atoms.activity),
        status: store.get(mgr.atoms.agentStatus),
        messages: store.get(mgr.atoms.messagesList),
        pending: store.get(mgr.atoms.pendingMessages),
      };
      const listener = jest.fn();
      const unsubscribe = store.sub(mgr.atoms.worktreeChangesRefresh, listener);

      mockSessionCallbacks.onEvent?.(ready);
      expect(store.get(mgr.atoms.worktreeChangesRefresh)).toEqual({
        cloudSessionId: 'agent-1',
        revision: 2,
        connectionVersion: 0,
      });
      mockSessionCallbacks.onEvent?.(connected);
      const firstConnected = store.get(mgr.atoms.worktreeChangesRefresh);
      expect(firstConnected).toEqual({
        cloudSessionId: 'agent-1',
        revision: 2,
        connectionVersion: 1,
      });
      mockSessionCallbacks.onEvent?.(connected);
      expect(store.get(mgr.atoms.worktreeChangesRefresh)).toEqual({
        cloudSessionId: 'agent-1',
        revision: 2,
        connectionVersion: 2,
      });
      expect(store.get(mgr.atoms.worktreeChangesRefresh)).not.toBe(firstConnected);
      expect(listener).toHaveBeenCalledTimes(3);
      expect(store.get(mgr.atoms.activity)).toBe(state.activity);
      expect(store.get(mgr.atoms.agentStatus)).toBe(state.status);
      expect(store.get(mgr.atoms.messagesList)).toBe(state.messages);
      expect(store.get(mgr.atoms.pendingMessages)).toBe(state.pending);
      unsubscribe();
      mgr.destroy();
    });

    it('retains the highest ready revision and object when updates are coalesced', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const listener = jest.fn();
      const unsubscribe = config.store.sub(mgr.atoms.worktreeChangesRefresh, listener);
      try {
        mockSessionCallbacks.onEvent?.(ready);
        mockSessionCallbacks.onEvent?.({ ...ready, revision: 3 });
        const latestSignal = config.store.get(mgr.atoms.worktreeChangesRefresh);
        for (const revision of [2, 3, 1]) {
          mockSessionCallbacks.onEvent?.({ ...ready, revision });
          expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBe(latestSignal);
        }
        expect(latestSignal).toEqual({
          cloudSessionId: 'agent-1',
          revision: 3,
          connectionVersion: 0,
        });
        expect(listener).toHaveBeenCalledTimes(2);
      } finally {
        unsubscribe();
        mgr.destroy();
      }
    });

    it.each([1, 2, 3])(
      'preserves the reconnect version when followed by ready revision %s',
      async revision => {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        try {
          mockSessionCallbacks.onEvent?.(ready);
          mockSessionCallbacks.onEvent?.(connected);
          const connectedSignal = config.store.get(mgr.atoms.worktreeChangesRefresh);
          mockSessionCallbacks.onEvent?.({ ...ready, revision });
          expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toEqual({
            cloudSessionId: 'agent-1',
            revision: Math.max(2, revision),
            connectionVersion: 1,
          });
          if (revision <= 2) {
            expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBe(connectedSignal);
          } else {
            expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).not.toBe(connectedSignal);
          }
        } finally {
          mgr.destroy();
        }
      }
    );

    it.each([ready, connected])('ignores mismatched Cloud session IDs for $type', async event => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      for (const cloudSessionId of ['agent-other', 'ses-1', '']) {
        mockSessionCallbacks.onEvent?.({ ...event, cloudSessionId });
        expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
      }
      mgr.destroy();
    });

    it('ignores signals without a current Cloud session or envelope identity', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          cloudAgentSessionId: null,
        }),
      });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onEvent?.(ready);
      mockSessionCallbacks.onEvent?.(connected);
      expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
      config.store.set(mgr.atoms.sessionId, cloudAgentId('agent-1'));
      mockSessionCallbacks.onEvent?.({ type: 'connected' });
      expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
      mgr.destroy();
    });

    it.each(['ses-1', 'ses-2'])(
      'resets and rejects stale callbacks when switching to %s',
      async nextId => {
        const config = createMockConfig({
          fetchSession: jest
            .fn()
            .mockResolvedValueOnce(defaultFetchedSession)
            .mockResolvedValueOnce({
              ...defaultFetchedSession,
              kiloSessionId: kiloId(nextId),
              cloudAgentSessionId: cloudAgentId('agent-2'),
            }),
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        const oldOnEvent = mockSessionCallbacks.onEvent;
        oldOnEvent?.({ ...ready, revision: 10 });
        oldOnEvent?.(connected);
        oldOnEvent?.(connected);
        const switching = mgr.switchSession(kiloId(nextId));
        expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
        oldOnEvent?.(connected);
        expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
        await switching;
        for (const event of [ready, connected]) {
          oldOnEvent?.({ ...event, cloudSessionId: 'agent-2' });
          mockSessionCallbacks.onEvent?.(event);
          expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
        }
        mockSessionCallbacks.onEvent?.({ ...ready, cloudSessionId: 'agent-2' });
        expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toEqual({
          cloudSessionId: 'agent-2',
          revision: 2,
          connectionVersion: 0,
        });
        mockSessionCallbacks.onEvent?.({ ...connected, cloudSessionId: 'agent-2' });
        expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toEqual({
          cloudSessionId: 'agent-2',
          revision: 2,
          connectionVersion: 1,
        });
        mgr.destroy();
      }
    );

    it('resets on destroy and rejects retained callbacks', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const oldOnEvent = mockSessionCallbacks.onEvent;
      oldOnEvent?.(ready);
      mgr.destroy();
      expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
      oldOnEvent?.(ready);
      oldOnEvent?.(connected);
      expect(config.store.get(mgr.atoms.worktreeChangesRefresh)).toBeNull();
    });
  });

  describe('workspaceArtifactsRefresh', () => {
    const changed = {
      type: 'workspace.artifacts.changed',
      cloudSessionId: 'agent-1',
      revision: 2,
    } satisfies NormalizedEvent;
    const connected = {
      type: 'connected',
      cloudSessionId: 'agent-1',
      sessionStatus: { type: 'idle' },
    } satisfies NormalizedEvent;

    it('ignores stale revisions and bumps the connection version on reconnect', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      expect(config.store.get(mgr.atoms.workspaceArtifactsRefresh)).toBeNull();

      mockSessionCallbacks.onEvent?.(changed);
      const firstChange = config.store.get(mgr.atoms.workspaceArtifactsRefresh);
      expect(firstChange).toEqual({
        cloudSessionId: 'agent-1',
        revision: 2,
        connectionVersion: 0,
      });

      mockSessionCallbacks.onEvent?.({ ...changed, revision: 2 });
      mockSessionCallbacks.onEvent?.({ ...changed, revision: 1 });
      expect(config.store.get(mgr.atoms.workspaceArtifactsRefresh)).toBe(firstChange);

      mockSessionCallbacks.onEvent?.(connected);
      expect(config.store.get(mgr.atoms.workspaceArtifactsRefresh)).toEqual({
        cloudSessionId: 'agent-1',
        revision: 2,
        connectionVersion: 1,
      });

      mockSessionCallbacks.onEvent?.({ ...changed, revision: 3 });
      expect(config.store.get(mgr.atoms.workspaceArtifactsRefresh)).toEqual({
        cloudSessionId: 'agent-1',
        revision: 3,
        connectionVersion: 1,
      });
      mgr.destroy();
      expect(config.store.get(mgr.atoms.workspaceArtifactsRefresh)).toBeNull();
    });

    it('ignores other Cloud sessions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onEvent?.({ ...changed, cloudSessionId: 'agent-other' });
      expect(config.store.get(mgr.atoms.workspaceArtifactsRefresh)).toBeNull();
      mgr.destroy();
    });
  });

  describe('switchSession', () => {
    it('saves the latest live transcript before clearing the outgoing session', async () => {
      const cached = new Map<string, SessionSnapshotPage>();
      const config = createMockConfig({
        writeCachedSnapshotPage: page => cached.set(page.info.id, page),
        readCachedSnapshotPage: async id => cached.get(id) ?? null,
        fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
      });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const storage = latestStorage;
      if (!storage) throw new Error('Expected session storage');
      const message = createStoredMessage('latest-message', 'ses-1', 'user');
      storage.upsertMessage(message.info);
      storage.upsertPart(
        message.info.id,
        stubTextPart({
          id: 'latest-part',
          messageID: message.info.id,
          sessionID: 'ses-1',
          text: 'latest live text',
        })
      );

      await mgr.switchSession(kiloId('ses-2'));
      expect(cached.get('ses-1')?.messages[0]?.parts[0]).toMatchObject({
        text: 'latest live text',
      });
      expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(0);

      await mgr.switchSession(kiloId('ses-1'));
      expect(config.store.get(mgr.atoms.messagesList)[0]?.parts[0]).toMatchObject({
        text: 'latest live text',
      });
      mgr.destroy();
    });

    it('saves the loaded transcript when the session is left without a switch', async () => {
      const cached = new Map<string, SessionSnapshotPage>();
      const config = createMockConfig({
        writeCachedSnapshotPage: page => cached.set(page.info.id, page),
        fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
      });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      latestStorage?.upsertMessage(createStoredMessage('latest-message', 'ses-1', 'user').info);

      mgr.destroy();

      expect(cached.get('ses-1')?.messages).toHaveLength(1);
    });

    it('repaints cached preparation rows until live state reports its own', async () => {
      const cached = new Map<string, CachedSessionSnapshotPage>();
      const attempt: PreparationAttempt = {
        id: 'prep-1',
        triggerMessageId: 'latest-message',
        status: 'completed',
        startedAt: 1,
        completedAt: 2,
        revision: 1,
        steps: [],
      };
      const livePreparation = jest.fn<readonly PreparationAttempt[], []>(() => [attempt]);
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getPreparationAttempts.mockImplementation(livePreparation);
      try {
        const config = createMockConfig({
          writeCachedSnapshotPage: page => cached.set(page.info.id, page),
          readCachedSnapshotPage: async id => cached.get(id) ?? null,
          fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        const storage = latestStorage;
        if (!storage) throw new Error('Expected session storage');
        storage.upsertMessage(createStoredMessage('latest-message', 'ses-1', 'user').info);
        notifyStateChange?.();

        livePreparation.mockReturnValue([]);
        await mgr.switchSession(kiloId('ses-2'));
        expect(cached.get('ses-1')?.preparationAttempts).toEqual([attempt]);

        // The new live state is empty until its replay lands.
        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));
        notifyStateChange?.();
        expect(config.store.get(mgr.atoms.preparationAttempts)).toEqual([attempt]);

        const replayed = { ...attempt, revision: 2 };
        livePreparation.mockReturnValue([replayed]);
        notifyStateChange?.();
        expect(config.store.get(mgr.atoms.preparationAttempts)).toEqual([replayed]);
        mgr.destroy();
      } finally {
        mockSession.state.getPreparationAttempts.mockReturnValue([]);
      }
    });

    it("shows the live page's preparation rows until the stream reports its own", async () => {
      const attempt: PreparationAttempt = {
        id: 'prep-1',
        triggerMessageId: 'msg-1',
        status: 'completed',
        startedAt: 1,
        completedAt: 2,
        revision: 1,
        steps: [],
      };
      const livePreparation = jest.fn<readonly PreparationAttempt[], []>(() => []);
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getPreparationAttempts.mockImplementation(livePreparation);
      try {
        const config = createMockConfig({
          fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
          fetchSnapshotPage: createPageFetchMock(async () => ({
            ...makePage({ kiloSessionId: 'ses-1', messages: [] }),
            preparationAttempts: [attempt],
          })),
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));
        notifyStateChange?.();
        expect(config.store.get(mgr.atoms.preparationAttempts)).toEqual([attempt]);

        const replayed = { ...attempt, revision: 2 };
        livePreparation.mockReturnValue([replayed]);
        notifyStateChange?.();
        expect(config.store.get(mgr.atoms.preparationAttempts)).toEqual([replayed]);
        mgr.destroy();
      } finally {
        mockSession.state.getPreparationAttempts.mockReturnValue([]);
      }
    });

    it('continues switching when the outgoing transcript cache fails', async () => {
      const config = createMockConfig({
        writeCachedSnapshotPage: () => {
          throw new Error('Cache unavailable');
        },
        fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
      });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      await mgr.switchSession(kiloId('ses-2'));
      expect(config.store.get(mgr.atoms.fetchedSessionData)?.kiloSessionId).toBe('ses-2');
      mgr.destroy();
    });

    it('sets isLoading=true synchronously and clears it after completion', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const promise = mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(true);

      await promise;
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
    });

    it('ends the open with its error when the stream refuses it before connecting', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      mockSession.state.getActivity.mockReturnValue({ type: 'connecting' } as SessionActivity);
      mockSession.connect.mockImplementationOnce(() => {});

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(true);

      mockSessionCallbacks.onError?.('Session not found or access denied');

      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
      expect(config.store.get(mgr.atoms.statusIndicator)).toEqual(
        expect.objectContaining({ type: 'error', message: 'Session not found or access denied' })
      );
      mgr.destroy();
    });

    describe('cached initial transcript', () => {
      // Keep the state-subscription fallback and the mock's automatic connect
      // callbacks from clearing loading, so only the cached paint or an
      // explicit replay can. This isolates the new hook's behavior.
      function silenceReplay(): void {
        mockSession.state.getActivity.mockReturnValue({
          type: 'connecting',
        } as SessionActivity);
        mockSession.connect.mockImplementationOnce(() => {});
      }

      function cachedPage(id: string, messageIds: string[]): SessionSnapshotPage {
        return {
          info: { id },
          messages: messageIds.map(messageId => ({
            info: stubUserMessage({ id: messageId, sessionID: id }),
            parts: [],
          })),
          nextCursor: null,
          omittedItemCount: 0,
        };
      }

      it('leaves loading true until replay when no cached-snapshot hook is provided', async () => {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));

        expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(true);

        mockSessionCallbacks.onReplayComplete?.();
        expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
      });

      it('paints a cached transcript and clears loading before the transport connects', async () => {
        const readCachedSnapshotPage = jest
          .fn()
          .mockResolvedValue(cachedPage('ses-1', ['msg-cache-1', 'msg-cache-2']));
        const config = createMockConfig({ readCachedSnapshotPage });
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));

        expect(readCachedSnapshotPage).toHaveBeenCalledWith('ses-1');
        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(2);
        expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
      });

      it('applies a synchronous cached page and its settings before switchSession yields', () => {
        const sessionConfig = {
          sessionId: kiloId('ses-1'),
          repository: 'kilo/repo',
          mode: 'code',
          model: 'kilo/model',
        };
        const config = createMockConfig({
          readCachedSnapshotPage: id => ({ ...cachedPage(id, ['msg-cache-1']), sessionConfig }),
        });
        const mgr = createSessionManager(config);
        silenceReplay();

        void mgr.switchSession(kiloId('ses-1'));

        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(1);
        expect(config.store.get(mgr.atoms.sessionConfig)).toEqual(sessionConfig);
        expect(config.store.get(mgr.atoms.cachedTranscriptSessionId)).toBe('ses-1');
        expect(config.store.get(mgr.atoms.activeSessionType)).toBe('cloud-agent');
        expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
      });

      it('advertises a cached transcript refresh until the live page lands', async () => {
        const live = deferred<SessionSnapshotPageOutcome | null>();
        const config = createMockConfig({
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', ['msg-cache-1'])),
          fetchSnapshotPage: createPageFetchMock(() => live.promise),
        });
        const mgr = createSessionManager(config);

        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));

        // Cached rows are readable, but they are the cached page: the refresh
        // stays advertised while the live page is in flight.
        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(1);
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(true);

        live.resolve(
          makePage({
            kiloSessionId: 'ses-1',
            messages: [makePageMessage('msg-live-1', 'ses-1', 'live')],
          })
        );
        await new Promise<void>(resolve => setImmediate(resolve));

        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(
          false
        );
      });

      it('reports live history replay from switch until replay completes, and again on reconnect', async () => {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));
        expect(config.store.get(mgr.atoms.isReplayingLiveHistory)).toBe(true);

        mockSessionCallbacks.onReplayComplete?.();
        expect(config.store.get(mgr.atoms.isReplayingLiveHistory)).toBe(false);

        mockSessionCallbacks.onSessionCreated?.({ id: kiloId('ses-1') });
        expect(config.store.get(mgr.atoms.isReplayingLiveHistory)).toBe(true);
        mgr.destroy();
      });

      it('clears the cached transcript refresh on a replay-complete-only transport', async () => {
        const config = createMockConfig({
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', ['msg-cache-1'])),
        });
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(true);

        mockSessionCallbacks.onReplayComplete?.();
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(
          false
        );
      });

      it('retains cached messages and parts omitted from the live page alongside live arrivals', async () => {
        const live = deferred<SessionSnapshotPageOutcome | null>();
        const cached = {
          ...cachedPage('ses-1', ['msg-retained', 'msg-omitted']),
          messages: [
            makePageMessage('msg-retained', 'ses-1', 'omitted cached part'),
            makePageMessage('msg-omitted', 'ses-1', 'omitted cached message'),
          ],
        };
        const config = createMockConfig({
          readCachedSnapshotPage: async () => cached,
          fetchSnapshotPage: createPageFetchMock(() => live.promise),
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));
        const storage = latestStorage;
        if (!storage) throw new Error('Expected session storage');
        storage.upsertMessage(createStoredMessage('msg-live-event', 'ses-1', 'user').info);
        const fresh = makePageMessage('msg-retained', 'ses-1', 'fresh live part');
        fresh.parts[0].id = 'fresh-part-id';

        live.resolve(makePage({ kiloSessionId: 'ses-1', messages: [fresh] }));
        await new Promise<void>(resolve => setImmediate(resolve));

        expect(config.store.get(mgr.atoms.messagesList).map(message => message.info.id)).toEqual(
          expect.arrayContaining(['msg-retained', 'msg-omitted', 'msg-live-event'])
        );
        expect(storage.getParts('msg-omitted')).toEqual(cached.messages[1].parts);
        expect(storage.getParts('msg-retained')).toEqual(
          expect.arrayContaining([...cached.messages[0].parts, ...fresh.parts])
        );
        expect(config.store.get(mgr.atoms.isRefreshingCachedTranscript)).toBe(false);
        mgr.destroy();
      });

      it('retains cached rows and reader scroll intent through a metadata retry and an empty live page', async () => {
        const metadata = deferred<FetchedSessionData>();
        const config = createMockConfig({
          fetchSession: jest
            .fn()
            .mockRejectedValueOnce(new Error('offline'))
            .mockReturnValueOnce(metadata.promise)
            .mockResolvedValue(defaultFetchedSession),
          readCachedSnapshotPage: async id => cachedPage(id, ['msg-retained']),
          fetchSnapshotPage: createPageFetchMock(async () =>
            makePage({ kiloSessionId: 'ses-1', messages: [] })
          ),
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(1);
        const rows = config.store.get(mgr.atoms.messagesList);
        const readerIntent = { shouldAutoScroll: false };
        config.store.set(mgr.atoms.chatUI, readerIntent);

        const retry = mgr.switchSession(kiloId('ses-1'));
        expect(config.store.get(mgr.atoms.messagesList)).toBe(rows);
        expect(config.store.get(mgr.atoms.chatUI)).toBe(readerIntent);
        metadata.resolve(defaultFetchedSession);
        await retry;
        await new Promise<void>(resolve => setImmediate(resolve));

        expect(config.store.get(mgr.atoms.messagesList).map(message => message.info.id)).toEqual([
          'msg-retained',
        ]);
        expect(config.store.get(mgr.atoms.chatUI)).toBe(readerIntent);
        expect(config.store.get(mgr.atoms.isRefreshingCachedTranscript)).toBe(false);

        await mgr.switchSession(kiloId('ses-2'));
        expect(config.store.get(mgr.atoms.chatUI)).toEqual({ shouldAutoScroll: true });
        mgr.destroy();
      });

      it('clears the cached transcript refresh when a legacy transport replays its snapshot', async () => {
        // Without `fetchSnapshotPage` the transport has no `onInitialPageLoaded`
        // to report the live read, and the legacy `fetchSnapshot` fallback of
        // the cloud-agent and read-only transports never emits
        // `onReplayComplete` either. The root `session.created` it replays with
        // the live snapshot is the only landing signal, so the refresh must not
        // outlive it.
        const config = createMockConfig({
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', ['msg-cache-1'])),
        });
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(true);

        mockSessionCallbacks.onSessionCreated?.({ id: kiloId('ses-1') });
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(
          false
        );
      });

      it('stops advertising the refresh when the open fails over cached rows', async () => {
        const config = createMockConfig({
          fetchSession: jest.fn().mockRejectedValue(new Error('offline')),
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', ['cached'])),
        });
        const mgr = createSessionManager(config);

        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));

        // The rows stay, but the error indicator owns that state now.
        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(1);
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(
          false
        );
        expect(config.store.get(mgr.atoms.statusIndicator)?.type).toBe('error');
      });

      it('advertises the refresh while a retry preserves the transcript', async () => {
        const config = createMockConfig({
          fetchSession: jest.fn().mockRejectedValue(new Error('offline')),
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', ['cached'])),
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));

        const retry = mgr.switchSession(kiloId('ses-1'));
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(true);

        await retry;
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(
          false
        );
      });

      it('keeps the composer model picks through a same-session retry', async () => {
        let metadataReads = 0;
        const config = createMockConfig({
          // The retry fails the same way the first open did, so the preserved
          // state is what the user is looking at.
          fetchSession: jest.fn(async (id: KiloSessionId) => {
            metadataReads += 1;
            if (metadataReads <= 2) throw new Error('offline');
            return { ...defaultFetchedSession, kiloSessionId: id };
          }),
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', ['cached'])),
        });
        const mgr = createSessionManager(config);
        const remoteOverride = {
          source: 'cli-catalog',
          selection: {
            model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
            variant: 'high',
          },
        } as const;
        const cloudAgentOverride = { model: 'openai/gpt-5', variant: 'high' };

        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(1);
        mgr.setRemoteModelOverride(remoteOverride);
        mgr.setCloudAgentModelOverride(cloudAgentOverride);
        config.store.set(mgr.atoms.sessionConfig, {
          sessionId: cloudAgentId('agent-1'),
          repository: 'test/repo',
          model: 'gpt-5',
          providerID: 'openai',
          mode: 'architect',
          variant: 'high',
        });
        const sessionConfig = config.store.get(mgr.atoms.sessionConfig);

        const retry = mgr.switchSession(kiloId('ses-1'));
        // The retry runs the preserve path: the rows stay, and the picks belong
        // to the session those rows are the transcript of.
        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(true);
        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(1);
        expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(remoteOverride);
        expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toEqual(
          cloudAgentOverride
        );

        await retry;
        expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(remoteOverride);
        expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toEqual(
          cloudAgentOverride
        );
        // The web composer's own selection lives in the session config, so it
        // has to survive with the picks the retry keeps.
        expect(config.store.get(mgr.atoms.sessionConfig)).toEqual(sessionConfig);

        // A later retry that succeeds applies the session's stored metadata,
        // and the picks the user set still stand.
        expect(await mgr.switchSession(kiloId('ses-1'))).toBeUndefined();
        expect(config.store.get(mgr.atoms.sessionConfig)).toEqual(
          expect.objectContaining({ model: defaultFetchedSession.model })
        );
        expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(remoteOverride);
        expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toEqual(
          cloudAgentOverride
        );

        // The retried session's CLI is rediscovered after the open, so the
        // pick must also survive that attach and the catalog it brings.
        mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
        mockSessionCallbacks.onRemoteModelStateChange?.({
          ownerConnectionId: null,
          protocol: 'unknown',
          refresh: 'idle',
        });
        mockSessionCallbacks.onRemoteModelStateChange?.({
          ownerConnectionId: 'owner-after-retry',
          protocol: 'unknown',
          refresh: 'loading',
        });
        expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(remoteOverride);
        mockSessionCallbacks.onRemoteModelStateChange?.({
          ownerConnectionId: 'owner-after-retry',
          protocol: 'v1',
          catalog: {
            protocolVersion: 1,
            providers: [
              {
                id: 'anthropic',
                name: 'Anthropic',
                models: [
                  {
                    id: 'claude-sonnet-4',
                    name: 'Claude Sonnet 4',
                    variants: ['high'],
                    capabilities: { attachment: true, reasoning: true },
                    limits: { context: 200_000, output: 64_000 },
                  },
                ],
              },
            ],
            truncated: false,
          },
          refresh: 'idle',
        });
        expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(remoteOverride);

        // A catalog that does not offer the pick drops it.
        mockSessionCallbacks.onRemoteModelStateChange?.({
          ownerConnectionId: 'owner-after-retry',
          protocol: 'v1',
          catalog: {
            protocolVersion: 1,
            providers: [
              {
                id: 'anthropic',
                name: 'Anthropic',
                models: [
                  {
                    id: 'claude-opus-4',
                    name: 'Claude Opus 4',
                    variants: [],
                    capabilities: { attachment: true, reasoning: true },
                    limits: { context: 200_000, output: 64_000 },
                  },
                ],
              },
            ],
            truncated: false,
          },
          refresh: 'idle',
        });
        expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();

        // A real switch still drops them: they never apply to another session.
        // The catalog above already cleared the remote pick, so it is re-set
        // here for the switch to have something to drop.
        mgr.setRemoteModelOverride(remoteOverride);
        mgr.setCloudAgentModelOverride(cloudAgentOverride);
        await mgr.switchSession(kiloId('ses-2'));
        expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();
        expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toBeNull();
        expect(config.store.get(mgr.atoms.sessionConfig)).toEqual(
          expect.objectContaining({ model: defaultFetchedSession.model })
        );

        mgr.setRemoteModelOverride(remoteOverride);
        mgr.setCloudAgentModelOverride(cloudAgentOverride);
        mgr.destroy();
        expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();
        expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toBeNull();
        expect(config.store.get(mgr.atoms.sessionConfig)).toBeNull();
      });

      it('never advertises a refresh without a cached-page reader', async () => {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));

        expect(atomValue<boolean>(config.store, mgr.atoms.isRefreshingCachedTranscript)).toBe(
          false
        );
      });

      it('counts the first page omitted items once when the live page repeats the cached page', async () => {
        const readCachedSnapshotPage = jest.fn().mockResolvedValue({
          ...cachedPage('ses-1', ['msg-cache-1']),
          omittedItemCount: 7,
        });
        const fetchSnapshotPage = createPageFetchMock(async () =>
          makePage({
            kiloSessionId: 'ses-1',
            messages: [makePageMessage('msg-cache-1', 'ses-1', 'cached')],
            omittedItemCount: 7,
          })
        );
        const config = createMockConfig({ readCachedSnapshotPage, fetchSnapshotPage });
        const mgr = createSessionManager(config);

        await mgr.switchSession(kiloId('ses-1'));
        await new Promise<void>(resolve => setImmediate(resolve));

        // The cached replay and the live first page are the same page: the
        // second must replace the first's contribution, not double it.
        expect(atomValue<number>(config.store, mgr.atoms.olderMessagesOmittedItemCount)).toBe(7);
      });

      it('keeps the skeleton when the cached read returns null', async () => {
        const config = createMockConfig({
          readCachedSnapshotPage: jest.fn().mockResolvedValue(null),
        });
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));

        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
        expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(true);
      });

      it('paints cached rows while metadata is pending and retains them after a network failure', async () => {
        const metadata = deferred<FetchedSessionData>();
        const config = createMockConfig({
          fetchSession: jest.fn().mockReturnValue(metadata.promise),
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', ['cached'])),
        });
        const mgr = createSessionManager(config);
        const opening = mgr.switchSession(kiloId('ses-1'));
        await Promise.resolve();
        await Promise.resolve();

        expect(config.store.get(mgr.atoms.messagesList).map(message => message.info.id)).toEqual([
          'cached',
        ]);
        expect(config.store.get(mgr.atoms.canSend)).toBe(false);
        expect(mockSession.connect).not.toHaveBeenCalled();
        metadata.reject(new Error('fetch failed'));
        await opening;
        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(1);
        expect(config.store.get(mgr.atoms.statusIndicator)?.type).toBe('error');
      });

      it('applies a cached page that arrives after the open starts', async () => {
        const metadata = deferred<FetchedSessionData>();
        let cached: CachedSessionSnapshotPage | null = null;
        let notify: ((id: KiloSessionId) => void) | undefined;
        const unsubscribe = jest.fn();
        const config = createMockConfig({
          fetchSession: jest.fn().mockReturnValue(metadata.promise),
          readCachedSnapshotPage: jest.fn(() => cached),
          subscribeCachedSnapshotPage: listener => {
            notify = listener;
            return unsubscribe;
          },
        });
        const mgr = createSessionManager(config);
        const opening = mgr.switchSession(kiloId('ses-1'));
        await Promise.resolve();
        await Promise.resolve();
        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(0);

        notify?.(kiloId('ses-other'));
        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(0);

        cached = cachedPage('ses-1', ['late']);
        notify?.(kiloId('ses-1'));
        await Promise.resolve();
        expect(config.store.get(mgr.atoms.messagesList).map(message => message.info.id)).toEqual([
          'late',
        ]);
        expect(config.store.get(mgr.atoms.isLoading)).toBe(false);
        expect(config.store.get(mgr.atoms.isRefreshingCachedTranscript)).toBe(true);

        // Repeated cache notifications for the same open keep the page already applied.
        cached = cachedPage('ses-1', ['replacement']);
        notify?.(kiloId('ses-1'));
        await Promise.resolve();
        expect(config.store.get(mgr.atoms.messagesList).map(message => message.info.id)).toEqual([
          'late',
        ]);

        metadata.resolve({ ...defaultFetchedSession, kiloSessionId: kiloId('ses-1') });
        await opening;
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        mgr.destroy();
      });

      it('stops watching for a late cached page once the open fails', async () => {
        const metadata = deferred<FetchedSessionData>();
        let cached: CachedSessionSnapshotPage | null = null;
        let notify: ((id: KiloSessionId) => void) | undefined;
        const unsubscribe = jest.fn();
        const config = createMockConfig({
          fetchSession: jest.fn().mockReturnValue(metadata.promise),
          readCachedSnapshotPage: jest.fn(() => cached),
          subscribeCachedSnapshotPage: listener => {
            notify = listener;
            return unsubscribe;
          },
        });
        const mgr = createSessionManager(config);
        const opening = mgr.switchSession(kiloId('ses-1'));
        await Promise.resolve();
        await Promise.resolve();

        metadata.reject(new Error('fetch failed'));
        await opening;
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        expect(config.store.get(mgr.atoms.statusIndicator)?.type).toBe('error');

        cached = cachedPage('ses-1', ['late']);
        notify?.(kiloId('ses-1'));
        await Promise.resolve();
        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(0);
        expect(config.store.get(mgr.atoms.isRefreshingCachedTranscript)).toBe(false);
        mgr.destroy();
      });

      it('stops watching for a late cached page once the open connects', async () => {
        const unsubscribe = jest.fn();
        let notify: ((id: KiloSessionId) => void) | undefined;
        const readCachedSnapshotPage = jest.fn(() => null);
        const config = createMockConfig({
          readCachedSnapshotPage,
          subscribeCachedSnapshotPage: listener => {
            notify = listener;
            return unsubscribe;
          },
        });
        const mgr = createSessionManager(config);

        await mgr.switchSession(kiloId('ses-1'));
        expect(unsubscribe).toHaveBeenCalledTimes(1);

        notify?.(kiloId('ses-1'));
        await Promise.resolve();
        expect(readCachedSnapshotPage).toHaveBeenCalledTimes(1);

        mgr.destroy();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      });

      it('defers the error screen until an in-flight cached read settles, then paints its rows', async () => {
        const cache = deferred<SessionSnapshotPage | null>();
        const config = createMockConfig({
          fetchSession: jest.fn().mockRejectedValue(new Error('fetch failed')),
          readCachedSnapshotPage: () => cache.promise,
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));

        // The cache read is still in flight: no premature error screen.
        expect(config.store.get(mgr.atoms.statusIndicator)).toBeNull();
        expect(config.store.get(mgr.atoms.isLoading)).toBe(true);

        cache.resolve(cachedPage('ses-1', ['cached']));
        await new Promise(resolve => setImmediate(resolve));

        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(1);
        expect(config.store.get(mgr.atoms.isLoading)).toBe(false);
        expect(config.store.get(mgr.atoms.statusIndicator)?.type).toBe('error');
      });

      it('surfaces the terminal error once a settled cache read paints nothing', async () => {
        const cache = deferred<SessionSnapshotPage | null>();
        const config = createMockConfig({
          fetchSession: jest.fn().mockRejectedValue(new Error('fetch failed')),
          readCachedSnapshotPage: () => cache.promise,
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        cache.resolve(null);
        await new Promise(resolve => setImmediate(resolve));

        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(0);
        expect(config.store.get(mgr.atoms.isLoading)).toBe(false);
        expect(config.store.get(mgr.atoms.statusIndicator)?.type).toBe('error');
      });

      it('keeps the skeleton when a stalled transport fails with nothing cached to paint', async () => {
        const config = createMockConfig({
          fetchSession: jest.fn().mockRejectedValue(new Error('Request timed out after 15000ms')),
          readCachedSnapshotPage: jest.fn().mockResolvedValue(null),
          isStalledTransportError: err =>
            err instanceof Error && err.message.startsWith('Request timed out'),
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        await new Promise(resolve => setImmediate(resolve));

        // A never-answering transport is a stalled open, not a failed one:
        // no error indicator, loading stays true so the slow-load state can
        // surface at its own threshold.
        expect(config.store.get(mgr.atoms.statusIndicator)).toBeNull();
        expect(config.store.get(mgr.atoms.isLoading)).toBe(true);
        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(0);
      });

      it('paints cached rows with an inline indicator when a stalled transport fails', async () => {
        const config = createMockConfig({
          fetchSession: jest.fn().mockRejectedValue(new Error('Request timed out after 15000ms')),
          readCachedSnapshotPage: jest
            .fn()
            .mockResolvedValue(cachedPage('ses-1', ['cached-stall'])),
          isStalledTransportError: err =>
            err instanceof Error && err.message.startsWith('Request timed out'),
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        await new Promise(resolve => setImmediate(resolve));

        expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(1);
        expect(config.store.get(mgr.atoms.isLoading)).toBe(false);
        expect(config.store.get(mgr.atoms.statusIndicator)?.type).toBe('error');
      });

      it('does not block the live connection on a stalled cache read or apply late stale rows', async () => {
        const cache = deferred<SessionSnapshotPage | null>();
        const config = createMockConfig({ readCachedSnapshotPage: () => cache.promise });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        expect(mockSession.connect).toHaveBeenCalledTimes(1);
        cache.resolve(cachedPage('ses-1', ['stale']));
        await Promise.resolve();
        expect(config.store.get(mgr.atoms.messagesList)).toEqual([]);
      });

      it.each(['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN'])(
        'retires cached content on authoritative %s even when the cache settles late',
        async code => {
          const cache = deferred<SessionSnapshotPage | null>();
          const config = createMockConfig({
            fetchSession: jest.fn().mockRejectedValue({ data: { code } }),
            readCachedSnapshotPage: () => cache.promise,
          });
          const mgr = createSessionManager(config);
          await mgr.switchSession(kiloId('ses-1'));
          cache.resolve(cachedPage('ses-1', ['private']));
          await Promise.resolve();
          expect(config.store.get(mgr.atoms.messagesList)).toEqual([]);
          expect(config.store.get(mgr.atoms.statusIndicator)?.type).toBe('error');
          expect(mockSession.connect).not.toHaveBeenCalled();
        }
      );

      it.each(['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN'])(
        'gates a cached page on a confirmed open for %s',
        async code => {
          // The stored page stays readable; the manager's own record still
          // applies.
          const cache = new Map<string, CachedSessionSnapshotPage>([
            ['ses-1', cachedPage('ses-1', ['msg-cached-1'])],
          ]);
          const readCachedSnapshotPage = jest.fn(
            async (id: KiloSessionId): Promise<CachedSessionSnapshotPage | null> =>
              cache.get(id) ?? null
          );
          const invalidateCachedSnapshotPage = jest.fn();
          const config = createMockConfig({
            fetchSession: jest
              .fn()
              .mockRejectedValueOnce({ data: { code } })
              .mockRejectedValueOnce(new Error('fetch failed'))
              .mockResolvedValue(defaultFetchedSession),
            readCachedSnapshotPage,
            invalidateCachedSnapshotPage,
          });
          const mgr = createSessionManager(config);

          await mgr.switchSession(kiloId('ses-1'));
          expect(invalidateCachedSnapshotPage).toHaveBeenCalledWith('ses-1');
          expect(config.store.get(mgr.atoms.messagesList)).toEqual([]);

          // A later open of the same id does not use the page.
          await mgr.switchSession(kiloId('ses-1'));
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(readCachedSnapshotPage).toHaveBeenCalledTimes(1);
          expect(config.store.get(mgr.atoms.messagesList)).toEqual([]);

          // The confirming open still has no page use; the next open may use
          // the page.
          await mgr.switchSession(kiloId('ses-1'));
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(readCachedSnapshotPage).toHaveBeenCalledTimes(1);

          await mgr.switchSession(kiloId('ses-1'));
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(readCachedSnapshotPage).toHaveBeenCalledTimes(2);
          expect(config.store.get(mgr.atoms.messagesList)).toHaveLength(1);
          mgr.destroy();
        }
      );

      it('keeps the open outcome when the invalidation hook throws', async () => {
        const config = createMockConfig({
          fetchSession: jest.fn().mockRejectedValue({ data: { code: 'FORBIDDEN' } }),
          invalidateCachedSnapshotPage: () => {
            throw new Error('cache unavailable');
          },
        });
        const mgr = createSessionManager(config);

        await mgr.switchSession(kiloId('ses-1'));

        expect(config.store.get(mgr.atoms.statusIndicator)?.type).toBe('error');
        expect(config.store.get(mgr.atoms.messagesList)).toEqual([]);
        expect(mockSession.connect).not.toHaveBeenCalled();
      });

      it('keeps the newest unconfirmed sessions inside the record limit and frees the oldest', async () => {
        const cache = new Map<string, CachedSessionSnapshotPage>();
        for (let index = 1; index <= 21; index += 1) {
          const id = `ses-unconfirmed-${index}`;
          cache.set(id, cachedPage(id, [`msg-${index}`]));
        }
        const unconfirmed = new Set<string>();
        const reads = new Map<string, number>();
        const config = createMockConfig({
          fetchSession: async (id: KiloSessionId) => {
            if (unconfirmed.has(id)) throw { data: { code: 'NOT_FOUND' } };
            return { ...defaultFetchedSession, kiloSessionId: id };
          },
          readCachedSnapshotPage: async (id: KiloSessionId) => {
            reads.set(id, (reads.get(id) ?? 0) + 1);
            return cache.get(id) ?? null;
          },
        });
        const mgr = createSessionManager(config);

        for (let index = 1; index <= 21; index += 1) {
          const id = kiloId(`ses-unconfirmed-${index}`);
          unconfirmed.add(id);
          await mgr.switchSession(id);
          await new Promise<void>(resolve => setImmediate(resolve));
          // The first open of an id happens before the server answers for it,
          // so it reads the page the consumer holds for that id.
          expect(reads.get(id)).toBe(1);
        }

        // The oldest record made room for the newer ones, so its page is read
        // again on the next open, while the newest record keeps its page
        // unused until the server answers.
        await mgr.switchSession(kiloId('ses-unconfirmed-1'));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(reads.get('ses-unconfirmed-1')).toBe(2);

        await mgr.switchSession(kiloId('ses-unconfirmed-21'));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(reads.get('ses-unconfirmed-21')).toBe(1);
        mgr.destroy();
      });

      it('retries on network return without blanking cached rows, and removes recovery listeners', async () => {
        let online: (() => void) | undefined;
        const unsubscribe = jest.fn();
        const metadata = deferred<FetchedSessionData>();
        const config = createMockConfig({
          fetchSession: jest
            .fn()
            .mockRejectedValueOnce(new Error('fetch failed'))
            .mockReturnValueOnce(metadata.promise),
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', ['cached'])),
          lifecycleHooks: {
            onOnline: handler => {
              online = handler;
              return unsubscribe;
            },
          },
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        const rows = config.store.get(mgr.atoms.messagesList);
        expect(rows).toHaveLength(1);
        const counts: number[] = [];
        const stop = config.store.sub(mgr.atoms.messagesList, () => {
          counts.push(config.store.get(mgr.atoms.messagesList).length);
        });
        expect(online).toBeDefined();
        online?.();
        expect(config.store.get(mgr.atoms.messagesList)).toBe(rows);
        expect(config.fetchSession).toHaveBeenCalledTimes(2);
        metadata.resolve(defaultFetchedSession);
        await Promise.resolve();
        await Promise.resolve();
        expect(mockSession.connect).toHaveBeenCalledTimes(1);
        expect(counts).not.toContain(0);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        stop();
        mgr.destroy();
        online?.();
        expect(config.fetchSession).toHaveBeenCalledTimes(2);
      });

      it('shows a cached empty transcript as this session, not as loading', async () => {
        const config = createMockConfig({
          readCachedSnapshotPage: jest.fn().mockResolvedValue(cachedPage('ses-1', [])),
        });
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));

        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
        expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
        expect(config.store.get(mgr.atoms.cachedTranscriptSessionId)).toBe('ses-1');
      });

      it('ignores a cached page whose session id does not match', async () => {
        const config = createMockConfig({
          readCachedSnapshotPage: jest
            .fn()
            .mockResolvedValue(cachedPage('ses-other', ['msg-other'])),
        });
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));

        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
        expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(true);
      });

      it('keeps the skeleton when the cached read rejects', async () => {
        const config = createMockConfig({
          readCachedSnapshotPage: jest.fn().mockRejectedValue(new Error('kv unavailable')),
        });
        const mgr = createSessionManager(config);
        silenceReplay();

        await mgr.switchSession(kiloId('ses-1'));

        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
        expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(true);
      });

      it('discards a cached page that resolves after a newer switchSession', async () => {
        let resolveCached!: (page: SessionSnapshotPage | null) => void;
        const pending = new Promise<SessionSnapshotPage | null>(resolve => {
          resolveCached = resolve;
        });
        const readCachedSnapshotPage = jest
          .fn()
          .mockReturnValueOnce(pending)
          .mockResolvedValue(null);
        const config = createMockConfig({ readCachedSnapshotPage });
        const mgr = createSessionManager(config);
        mockSession.state.getActivity.mockReturnValue({
          type: 'connecting',
        } as SessionActivity);

        const first = mgr.switchSession(kiloId('ses-old'));
        // Let `ses-old` pass its metadata fetch and park on the cached read.
        await Promise.resolve();
        const second = mgr.switchSession(kiloId('ses-new'));
        resolveCached(cachedPage('ses-old', ['msg-old']));
        await first;
        await second;

        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
      });
    });

    it('calls fetchSession with the right kiloSessionId', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-42'));
      expect(config.fetchSession).toHaveBeenCalledWith('ses-42');
    });

    it('sets sessionConfig from fetched data', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = atomValue<{
        sessionId: string;
        repository: string;
        mode: string;
        model: string;
        providerID?: string | null;
        variant?: string | null;
      }>(config.store, mgr.atoms.sessionConfig);
      expect(sessionConfig).toEqual({
        sessionId: 'agent-1',
        repository: 'test/repo',
        mode: 'code',
        model: 'claude-3-5-sonnet',
        providerID: null,
        variant: null,
        runtimeAgents: undefined,
      });
    });

    it('sets sessionId from fetched cloudAgentSessionId', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<string | null>(config.store, mgr.atoms.sessionId)).toBe('agent-1');
    });

    it('preserves an optional worktree identity without replacing chat identities', async () => {
      const worktreeId = 'worktree_12345678-1234-4234-8234-123456789abc';
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({ ...defaultFetchedSession, worktreeId }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      expect(
        atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData)
      ).toMatchObject({
        kiloSessionId: 'ses-1',
        cloudAgentSessionId: 'agent-1',
        worktreeId,
      });
      expect(atomValue<string | null>(config.store, mgr.atoms.sessionId)).toBe('agent-1');
    });

    it('carries the hosted storage limit reason from the session read', async () => {
      const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
      const config = createMockConfig({
        resolveSession: jest.fn().mockResolvedValue({
          type: 'cloud-agent',
          kiloSessionId: kiloId('ses-1'),
          cloudAgentSessionId,
        }),
        fetchCloudSession: jest.fn().mockResolvedValue({
          sessionId: cloudAgentSessionId,
          hostedStorageLimit: true,
        }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      expect(
        atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData)
      ).toMatchObject({ hostedStorageLimit: true });
    });

    it('applies a hosted storage refusal that arrives after the first metadata read', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(
        atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData).hostedStorageLimit
      ).toBeUndefined();

      // The background precreate settles after the chat opened: the push reaches the open chat.
      mockSessionCallbacks.onEvent?.({
        type: 'cloud.hosted.status',
        cloudSessionId: 'agent-1',
        hostedStorageLimit: true,
      });

      expect(
        atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData).hostedStorageLimit
      ).toBe(true);
    });

    it('clears the hosted storage refusal when the state returns to false', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onEvent?.({
        type: 'cloud.hosted.status',
        cloudSessionId: 'agent-1',
        hostedStorageLimit: true,
      });
      expect(
        atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData).hostedStorageLimit
      ).toBe(true);

      mockSessionCallbacks.onEvent?.({
        type: 'cloud.hosted.status',
        cloudSessionId: 'agent-1',
        hostedStorageLimit: false,
      });

      const data = atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData);
      expect(data).not.toHaveProperty('hostedStorageLimit');
    });

    it('does not carry a hosted storage refusal into a chat opened after it', async () => {
      const config = createMockConfig({
        fetchSession: jest
          .fn()
          .mockResolvedValueOnce({
            ...defaultFetchedSession,
            kiloSessionId: kiloId('ses-1'),
            cloudAgentSessionId: 'agent-1',
          })
          .mockResolvedValueOnce({
            ...defaultFetchedSession,
            kiloSessionId: kiloId('ses-2'),
            cloudAgentSessionId: 'agent-2',
          }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.switchSession(kiloId('ses-2'));
      mockSessionCallbacks.onEvent?.({
        type: 'cloud.hosted.status',
        cloudSessionId: 'agent-1',
        hostedStorageLimit: true,
      });

      const data = atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData);
      expect(data.cloudAgentSessionId).toBe('agent-2');
      expect(data.hostedStorageLimit).toBeUndefined();
    });

    it('does not carry a worktree identity into an ungrouped session', async () => {
      const config = createMockConfig({
        fetchSession: jest
          .fn()
          .mockResolvedValueOnce({
            ...defaultFetchedSession,
            worktreeId: 'worktree_12345678-1234-4234-8234-123456789abc',
          })
          .mockResolvedValueOnce(defaultFetchedSession),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.switchSession(kiloId('ses-2'));

      expect(
        atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData).worktreeId
      ).toBeUndefined();
    });

    it('opens a blank grouped sibling without preparing or initiating another turn', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          kiloSessionId: kiloId('ses-sibling'),
          worktreeId: 'worktree_12345678-1234-4234-8234-123456789abc',
          isInitiated: false,
          prompt: null,
          initialMessageId: null,
        }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-sibling'));

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(config.prepare).not.toHaveBeenCalled();
      expect(config.initiate).not.toHaveBeenCalled();
    });

    it('clears error on start', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      config.store.set(mgr.atoms.error, 'previous error');
      await mgr.switchSession(kiloId('ses-1'));

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
    });

    it('sets status indicator when fetchSession fails', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockRejectedValue(new Error('fetch failed')),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Connection lost. Please retry in a moment.',
          code: 'connection-lost',
        })
      );
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
    });

    it('does not set indicator when fetchSession fails for stale session', async () => {
      let rejectFetch: (err: Error) => void;
      const slowFetch = new Promise<FetchedSessionData>((_resolve, reject) => {
        rejectFetch = reject;
      });

      const config = createMockConfig({
        fetchSession: jest
          .fn()
          .mockReturnValueOnce(slowFetch)
          .mockResolvedValue(defaultFetchedSession),
      });
      const mgr = createSessionManager(config);

      const first = mgr.switchSession(kiloId('ses-old'));
      const second = mgr.switchSession(kiloId('ses-new'));
      rejectFetch!(new Error('network error'));
      await first;
      await second;

      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toBeNull();
    });

    it('uses kiloSessionId as sessionConfig.sessionId when cloudAgentSessionId is null', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          cloudAgentSessionId: null,
        }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-cli'));

      const sessionConfig = atomValue<{ sessionId: string } | null>(
        config.store,
        mgr.atoms.sessionConfig
      );
      expect(sessionConfig?.sessionId).toBe('ses-cli');
    });

    it('includes variant from fetched data in sessionConfig', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          variant: 'high',
        }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = atomValue<{
        sessionId: string;
        repository: string;
        mode: string;
        model: string;
        variant?: string | null;
      }>(config.store, mgr.atoms.sessionConfig);
      expect(sessionConfig?.variant).toBe('high');
    });

    it('forwards the required user web connection to session creation', async () => {
      const userWebConnection = { marker: 'shared' } as never;
      const config = createMockConfig({ userWebConnection });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const mockedCreate = jest.mocked(createCloudAgentSession);
      expect(mockedCreate.mock.calls[0][0].transport.userWebConnection).toBe(userWebConnection);
    });

    it('defaults variant to null when fetched data has no variant', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = atomValue<{
        sessionId: string;
        repository: string;
        mode: string;
        model: string;
        variant?: string | null;
      }>(config.store, mgr.atoms.sessionConfig);
      expect(sessionConfig?.variant).toBe(null);
    });

    it('uses the generic setup indicator for bare preparing cloud status', async () => {
      mockSession.state.getCloudStatus.mockReturnValue({ type: 'preparing' });
      mockSession.state.subscribe.mockImplementation(callback => {
        callback();
        return () => {};
      });

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toEqual(
        expect.objectContaining({
          type: 'progress',
          message: 'Setting up environment…',
          code: 'setting-up-environment',
        })
      );
    });

    it('exposes setup output and clears it when the manager is destroyed', async () => {
      mockSession.state.getSetupLog.mockReturnValue([
        'Running setup command 1 of 1: pnpm install',
        'Packages: +42',
      ]);

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      expect(atomValue<readonly string[]>(config.store, mgr.atoms.setupLog)).toEqual([
        'Running setup command 1 of 1: pnpm install',
        'Packages: +42',
      ]);

      mgr.destroy();

      expect(atomValue<readonly string[]>(config.store, mgr.atoms.setupLog)).toEqual([]);
    });

    it('clears cloud status indicator when cloud status returns to ready', async () => {
      let subscriptionCallback = (): void => {
        throw new Error('Expected service state subscription callback');
      };
      let cloudStatus: CloudStatus | null = {
        type: 'preparing',
        message: 'Setting up environment...',
      };
      mockSession.state.getCloudStatus.mockImplementation(() => cloudStatus);
      mockSession.state.subscribe.mockImplementation(callback => {
        subscriptionCallback = callback;
        callback();
        return () => {};
      });

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toEqual(
        expect.objectContaining({
          type: 'progress',
          message: 'Setting up environment...',
        })
      );

      cloudStatus = { type: 'ready' };
      subscriptionCallback();

      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toBeNull();
    });

    it('exposes a scheduled agent status without painting a status indicator', async () => {
      mockSession.state.getStatus.mockReturnValue({
        type: 'scheduled',
        scheduledAt: '2026-09-24T09:00:00.000Z',
      });

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      expect(atomValue<AgentStatus>(config.store, mgr.atoms.agentStatus)).toEqual({
        type: 'scheduled',
        scheduledAt: '2026-09-24T09:00:00.000Z',
      });
      // The session-detail connection row owns the scheduled reading; the
      // bottom-bar indicator stays empty.
      expect(atomValue(config.store, mgr.atoms.statusIndicator)).toBeNull();
    });

    it.each(['preparing', 'finalizing'] as const)(
      'allows queue sends during %s only for a resolved writable cloud transport',
      async phase => {
        mockSession.state.getCloudStatus.mockReturnValue({ type: phase });
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        expect(config.store.get(mgr.atoms.canSend)).toBe(false);
        await mgr.switchSession(kiloId('ses-1'));

        expect(config.store.get(mgr.atoms.canSend)).toBe(true);
        mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
        expect(config.store.get(mgr.atoms.canSend)).toBe(false);

        mockSessionCallbacks.onResolved?.({
          type: 'cloud-agent',
          kiloSessionId: kiloId('ses-1'),
          cloudAgentSessionId: cloudAgentId('agent-1'),
        });
        expect(config.store.get(mgr.atoms.canSend)).toBe(true);
        mockSession.send.mockResolvedValue(undefined);
        expect(
          await mgr.send({
            payload: {
              type: 'prompt',
              prompt: 'Queued follow-up',
              mode: 'code',
              model: 'test-model',
            },
          })
        ).toBe(true);
        expect(mockSession.send).toHaveBeenCalledTimes(1);

        mockSession.canSend = false;
        mockSessionCallbacks.onComposerCapabilityChange?.();
        expect(config.store.get(mgr.atoms.canSend)).toBe(false);
        mockSession.canSend = true;
        mockSessionCallbacks.onResolved?.({ type: 'read-only', kiloSessionId: kiloId('ses-1') });
        expect(config.store.get(mgr.atoms.canSend)).toBe(false);
        mgr.destroy();
      }
    );

    it('restores sending after a settled preparation failure without clearing its error', async () => {
      let subscriptionCallback = (): void => {
        throw new Error('Expected service state subscription callback');
      };
      let cloudStatus: CloudStatus | null = null;
      mockSession.state.getCloudStatus.mockImplementation(() => cloudStatus);
      mockSession.state.subscribe.mockImplementation(callback => {
        subscriptionCallback = callback;
        callback();
        return () => {};
      });
      mockSession.send.mockResolvedValue(undefined);

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.send({
        payload: {
          type: 'prompt',
          prompt: 'Failed preparation',
          mode: 'code',
          model: 'test-model',
        },
      });
      const failedMessageId = mockSession.send.mock.calls[0]?.[0].messageId;

      cloudStatus = { type: 'preparing', message: 'Setting up environment...' };
      subscriptionCallback();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      cloudStatus = { type: 'finalizing', message: 'Wrapping up...' };
      subscriptionCallback();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      cloudStatus = { type: 'error', message: 'Clone failed' };
      subscriptionCallback();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue<CloudStatus | null>(config.store, mgr.atoms.cloudStatus)).toEqual(
        cloudStatus
      );
      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toEqual(expect.objectContaining({ type: 'error', message: 'Clone failed' }));

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Retry preparation', mode: 'code', model: 'test-model' },
      });
      const retryMessageId = mockSession.send.mock.calls[1]?.[0].messageId;
      expect(accepted).toBe(true);
      expect(retryMessageId).toEqual(expect.stringMatching(/^msg_/));
      expect(retryMessageId).not.toBe(failedMessageId);

      mockSession.canSend = false;
      subscriptionCallback();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(false);

      mockSessionCallbacks.onResolved?.({ type: 'read-only', kiloSessionId: kiloId('ses-1') });
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(false);
    });

    it('exposes active session type and remote model state from the live transport', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue(config.store, mgr.atoms.activeSessionType)).toBe('cloud-agent');

      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      const remoteState = {
        ownerConnectionId: 'owner',
        protocol: 'v1',
        catalog: {
          protocolVersion: 1,
          providers: [],
          currentModel: {
            model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
            variant: 'high',
          },
          defaultModel: { providerID: 'kilo', modelID: 'kilo-auto' },
          truncated: false,
        },
        refresh: 'idle',
      } satisfies RemoteModelState;
      mockSessionCallbacks.onRemoteModelStateChange?.(remoteState);

      expect(atomValue(config.store, mgr.atoms.activeSessionType)).toBe('remote');
      expect(atomValue(config.store, mgr.atoms.remoteModelState)).toEqual(remoteState);
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual(
        remoteState.catalog.currentModel
      );
    });

    it('replaces a catalog-derived observation when the session owner changes', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: {
          protocolVersion: 1,
          providers: [],
          currentModel: { model: { providerID: 'provider-a', modelID: 'model-a' } },
          truncated: false,
        },
        refresh: 'idle',
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'provider-a', modelID: 'model-a' },
      });

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-b',
        protocol: 'unknown',
        refresh: 'loading',
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toBeNull();

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-b',
        protocol: 'v1',
        catalog: {
          protocolVersion: 1,
          providers: [],
          currentModel: { model: { providerID: 'provider-b', modelID: 'model-b' } },
          truncated: false,
        },
        refresh: 'idle',
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'provider-b', modelID: 'model-b' },
      });
    });

    it('replaces a message-sourced observation when the session owner changes', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: {
          protocolVersion: 1,
          providers: [],
          currentModel: { model: { providerID: 'provider-a', modelID: 'model-a' } },
          truncated: false,
        },
        refresh: 'idle',
      });
      // A message the first owner ran is the freshest model it reported.
      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-owner-a', 'ses-1', {
          providerID: 'provider-message',
          modelID: 'model-from-message',
        }).info,
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'provider-message', modelID: 'model-from-message' },
      });

      // The replacement owner has no catalog yet: the replaced owner's
      // observation must not stand in for it.
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-b',
        protocol: 'unknown',
        refresh: 'loading',
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toBeNull();

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-b',
        protocol: 'v1',
        catalog: {
          protocolVersion: 1,
          providers: [],
          currentModel: { model: { providerID: 'provider-b', modelID: 'model-b' } },
          truncated: false,
        },
        refresh: 'idle',
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'provider-b', modelID: 'model-b' },
      });
    });

    it('drops the replaced owner observation when a disconnect separates the two owners', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: {
          protocolVersion: 1,
          providers: [],
          currentModel: { model: { providerID: 'provider-message', modelID: 'model-a' } },
          truncated: false,
        },
        refresh: 'idle',
      });
      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-owner-a', 'ses-1', {
          providerID: 'provider-message',
          modelID: 'model-a',
        }).info,
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'provider-message', modelID: 'model-a' },
      });

      // The replaced CLI leaves before its successor attaches, as it does when
      // a session is taken over: the observation leaves with it.
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: null,
        protocol: 'unknown',
        refresh: 'idle',
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toBeNull();

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-b',
        protocol: 'v1',
        catalog: {
          protocolVersion: 1,
          providers: [],
          currentModel: { model: { providerID: 'provider-b', modelID: 'model-b' } },
          truncated: false,
        },
        refresh: 'idle',
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'provider-b', modelID: 'model-b' },
      });
    });

    it('recomputes remote send capability without marking a disconnected owner read-only', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mockSession.canSend = false;
      mockSessionCallbacks.onComposerCapabilityChange?.();
      expect(atomValue(config.store, mgr.atoms.canSend)).toBe(false);
      expect(atomValue(config.store, mgr.atoms.isReadOnly)).toBe(false);

      mockSession.canSend = true;
      mockSessionCallbacks.onComposerCapabilityChange?.();
      expect(atomValue(config.store, mgr.atoms.canSend)).toBe(true);
    });

    it('delegates remote model retries to the active session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.retryRemoteModels();

      expect(mockSession.retryRemoteModels).toHaveBeenCalledTimes(1);
    });

    it('keeps session metadata authoritative over replayed root message models', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onSessionCreated?.({
        id: 'ses-1',
        model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'openai', modelID: 'gpt-5' },
        variant: 'high',
      });

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: stubUserMessage({
          id: 'msg-root',
          sessionID: 'ses-1',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'max',
        }),
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'openai', modelID: 'gpt-5' },
        variant: 'high',
      });

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-assistant', 'ses-1', {
          providerID: 'custom-provider',
          modelID: 'custom/model',
          variant: 'fast',
        }).info,
      });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'openai', modelID: 'gpt-5' },
        variant: 'high',
      });
    });

    it('lets a live message override a session-set model once replay has finished', async () => {
      // Regression test: `session.updated` can report a stale/default model
      // that never changes for a per-request override (the wrapper sends the
      // override straight through without persisting it to the session), so
      // once we're live, a message's own reported model must win.
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onSessionCreated?.({
        id: 'ses-1',
        model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
      });
      mockSessionCallbacks.onReplayComplete?.();

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: stubUserMessage({
          id: 'msg-live',
          sessionID: 'ses-1',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
        }),
      });

      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      });
    });

    it('keeps the selected Kilo2 variant through live user and assistant updates', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const model = { providerID: 'kilo', id: 'openai/gpt-5', variant: 'high' };
      mockSessionCallbacks.onSessionCreated?.({ id: 'ses-1', model });
      mockSessionCallbacks.onReplayComplete?.();
      const messages = readKilo2Messages(
        {
          id: 'ses-1',
          location: { directory: '/workspace/app' },
          model,
          time: { created: 1, updated: 3 },
        },
        [
          { id: 'msg_native_user', type: 'user', time: { created: 2 }, text: 'Continue' },
          {
            id: 'msg_native_assistant',
            type: 'assistant',
            agent: 'code',
            model,
            time: { created: 3 },
            content: [{ type: 'text', text: 'Working' }],
          },
        ]
      );
      for (const message of messages) {
        mockSessionCallbacks.onEvent?.({ type: 'message.updated', info: message.info });
        expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
          model: { providerID: 'kilo', modelID: 'openai/gpt-5' },
          variant: 'high',
        });
      }
      expect(atomValue(config.store, mgr.atoms.sessionConfig)).toMatchObject({ variant: 'high' });
    });

    it('uses a replayed root message model when session metadata has no model', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue(config.store, mgr.atoms.observedModel)).toBeNull();

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: stubUserMessage({
          id: 'msg-root',
          sessionID: 'ses-1',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        }),
      });

      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
        variant: 'high',
      });
    });

    it('ignores a live user message that omits model', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onSessionCreated?.({
        id: 'ses-1',
        model: { providerID: 'openai', id: 'gpt-5' },
      });
      mockSessionCallbacks.onReplayComplete?.();

      const info = stubUserMessage({
        id: 'msg-slim',
        sessionID: 'ses-1',
      });
      delete (info as { model?: unknown }).model;

      expect(() => {
        mockSessionCallbacks.onEvent?.({ type: 'message.updated', info });
      }).not.toThrow();
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'openai', modelID: 'gpt-5' },
      });
    });

    it('splits messages when a completed reasoning part omits time', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });
      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const completed = createStoredAssistantMessage('msg-slim', 'ses-root', {
        time: { created: 1, completed: 2 },
      });
      latestStorage.upsertMessage(completed.info);
      latestStorage.upsertPart(completed.info.id, {
        type: 'reasoning',
        id: 'part-slim',
        sessionID: 'ses-root',
        messageID: completed.info.id,
        text: 'thinking',
      } as Part);

      expect(() => atomValue(config.store, mgr.atoms.staticMessages)).not.toThrow();
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages)).toHaveLength(1);
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages)).toHaveLength(0);
    });

    it('keeps session metadata above the catalog current model', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onSessionCreated?.({
        id: 'ses-1',
        model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
      });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: {
          ...remoteCatalog,
          currentModel: {
            model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          },
          defaultModel: { providerID: 'kilo', modelID: 'kilo-auto' },
        },
        refresh: 'idle',
      });

      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'openai', modelID: 'gpt-5' },
        variant: 'high',
      });
    });

    it('keeps a message-observed model when the catalog current model arrives afterward', async () => {
      // Snapshot replay and catalog discovery are two independent async
      // round-trips racing on first load. A session with history should
      // land on the model its last message actually used, not whichever of
      // the two requests happened to finish last.
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-history', 'ses-1', {
          providerID: 'kilo',
          modelID: 'anthropic/claude-sonnet-4',
        }).info,
      });

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: {
          ...remoteCatalog,
          currentModel: { model: { providerID: 'openai', modelID: 'gpt-5' } },
        },
        refresh: 'idle',
      });

      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
      });
    });

    it('applies a live session.updated model while retaining the explicit override', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const override = {
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      } as const;

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      mockSessionCallbacks.onSessionCreated?.({
        id: 'ses-1',
        model: { providerID: 'openai', id: 'gpt-5' },
      });
      mgr.setRemoteModelOverride(override);

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-history', 'ses-1', {
          providerID: 'historical-provider',
          modelID: 'historical-model',
        }).info,
      });
      mockSessionCallbacks.onSessionUpdated?.({
        id: 'ses-1',
        model: { providerID: 'anthropic', id: 'claude-sonnet-4', variant: 'high' },
      });

      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
        variant: 'high',
      });
      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(override);
    });

    it('keeps an explicit override through a still-replaying observation, but clears it on owner change', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const catalog = {
        protocolVersion: 1,
        providers: [],
        truncated: false,
      } satisfies NonNullable<RemoteModelState['catalog']>;

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog,
        refresh: 'idle',
      });
      const override = {
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      } as const;
      mgr.setRemoteModelOverride(override);

      // onReplayComplete hasn't fired yet, so this message is still treated
      // as replayed history and must not clear the override (see the
      // dedicated "live" divergence test below for the post-replay case).
      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-assistant', 'ses-1', {
          providerID: 'openai',
          modelID: 'gpt-5',
        }).info,
      });

      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'openai', modelID: 'gpt-5' },
      });
      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(override);

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-b',
        protocol: 'unknown',
        refresh: 'loading',
      });
      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.remoteModelState)).toEqual({
        ownerConnectionId: 'owner-b',
        protocol: 'unknown',
        refresh: 'loading',
      });
    });

    it('clears a stale override once a live message shows the CLI actually used a different model', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      mgr.setRemoteModelOverride({
        source: 'cli-catalog',
        selection: { model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' } },
      });

      mockSessionCallbacks.onReplayComplete?.();

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-live', 'ses-1', {
          providerID: 'openai',
          modelID: 'gpt-5',
        }).info,
      });

      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'openai', modelID: 'gpt-5' },
      });
    });

    it('clears a stale override once a live message runs the same model on a different variant', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      mgr.setRemoteModelOverride({
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      });
      mockSessionCallbacks.onReplayComplete?.();

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-live', 'ses-1', {
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
        }).info,
      });

      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      });
    });

    it('keeps an override whose model and variant a live message echoes back', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      const override = {
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      } as const;
      mgr.setRemoteModelOverride(override);
      mockSessionCallbacks.onReplayComplete?.();

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-live', 'ses-1', {
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
          variant: 'high',
        }).info,
      });

      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(override);
    });

    it('keeps a fresh override intact through a reconnect that replays pre-override history', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      mockSessionCallbacks.onReplayComplete?.();

      const override = {
        source: 'cli-catalog',
        selection: { model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' } },
      } as const;
      mgr.setRemoteModelOverride(override);

      // A reconnect starts a fresh replay before the override was ever used.
      mockSessionCallbacks.onSessionCreated?.({ id: 'ses-1' });
      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-old', 'ses-1', {
          providerID: 'openai',
          modelID: 'gpt-5',
        }).info,
      });

      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(override);

      mockSessionCallbacks.onReplayComplete?.();
      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual(override);
    });

    it('clears an explicit override when the same owner changes to an incompatible protocol', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      mgr.setRemoteModelOverride({
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      });

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'legacy',
        refresh: 'idle',
      });

      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();
    });

    it('clears an explicit override when a same-owner catalog no longer contains its model', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      mgr.setRemoteModelOverride({
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      });

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: {
          ...remoteCatalog,
          providers: [{ ...remoteCatalog.providers[0], models: [] }],
        },
        refresh: 'idle',
      });

      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();
    });

    it('keeps a same-owner v1 model override but drops a removed variant', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      mgr.setRemoteModelOverride({
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      });

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: {
          ...remoteCatalog,
          providers: [
            {
              ...remoteCatalog.providers[0],
              models: [{ ...remoteCatalog.providers[0].models[0], variants: [] }],
            },
          ],
        },
        refresh: 'idle',
      });

      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual({
        source: 'cli-catalog',
        selection: { model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' } },
      });
    });

    it('keeps a cli-catalog override through an empty-catalog error that retains the catalog', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'idle',
      });
      mgr.setRemoteModelOverride({
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      });

      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'v1',
        catalog: remoteCatalog,
        refresh: 'error',
        error: 'Remote model catalog is empty',
      });

      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toEqual({
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      });
    });

    it('clears remote model state and override immediately when switching sessions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteModelStateChange?.({
        ownerConnectionId: 'owner-a',
        protocol: 'legacy',
        refresh: 'idle',
      });
      mgr.setRemoteModelOverride({
        source: 'legacy-gateway',
        selection: { model: { providerID: 'kilo', modelID: 'kilo-auto' } },
      });

      const switching = mgr.switchSession(kiloId('ses-2'));
      expect(atomValue(config.store, mgr.atoms.remoteModelState)).toEqual({
        ownerConnectionId: null,
        protocol: 'unknown',
        refresh: 'idle',
      });
      expect(atomValue(config.store, mgr.atoms.remoteModelOverride)).toBeNull();
      await switching;
    });

    it('reports attachments for Cloud Agent and optimistic remote, denies read-only', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);

      // Remote with no advertised capabilities: optimistic -> supported.
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);

      // Only an explicit negative downgrades.
      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: false });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);

      mockSessionCallbacks.onResolved?.({ type: 'read-only', kiloSessionId: kiloId('ses-1') });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);

      const switching = mgr.switchSession(kiloId('ses-2'));
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);
      await switching;
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);

      mgr.destroy();
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);
    });

    it('keeps isLoading true for remote sessions until initial history replay completes', async () => {
      // Reproduces: CLI heartbeats leave `connecting` while the snapshot page
      // fetch is still in flight. Clearing isLoading on first activity would
      // flash the empty state before replayed messages land.
      const subscriberCallbackRef: { current: (() => void) | null } = { current: null };
      const onRemoteSessionOpened = jest.fn();

      mockSession.state.getActivity.mockReturnValue({ type: 'connecting' as const });
      mockSession.state.subscribe.mockImplementation((callback: () => void) => {
        subscriberCallbackRef.current = callback;
        callback();
        return () => {};
      });

      type SessionFactory = (sessionConfig: {
        kiloSessionId: string;
        onResolved?: (resolved: ResolvedSession) => void;
      }) => MockSession;
      const defaultFactory = (createCloudAgentSession as jest.Mock).getMockImplementation() as
        | SessionFactory
        | undefined;
      expect(defaultFactory).toBeDefined();

      (createCloudAgentSession as jest.Mock).mockImplementationOnce(
        (sessionConfig: Parameters<SessionFactory>[0]) => {
          const session = defaultFactory!(sessionConfig);
          mockSession.connect.mockImplementation(() => {
            sessionConfig.onResolved?.({
              type: 'remote',
              kiloSessionId: kiloId(sessionConfig.kiloSessionId),
            });
          });
          return session;
        }
      );

      const config = createMockConfig({ onRemoteSessionOpened });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(true);
      expect(atomValue(config.store, mgr.atoms.activeSessionType)).toBe('remote');

      mockSession.state.getActivity.mockReturnValue({ type: 'busy' as const });
      subscriberCallbackRef.current!();

      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(true);
      expect(onRemoteSessionOpened).toHaveBeenCalledWith({ kiloSessionId: kiloId('ses-1') });

      mockSessionCallbacks.onReplayComplete?.();
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
    });

    it('clears isLoading on first activity after remote replay completes and for non-remote sessions', async () => {
      type SessionFactory = (sessionConfig: {
        kiloSessionId: string;
        onResolved?: (resolved: ResolvedSession) => void;
      }) => MockSession;
      const defaultFactory = (createCloudAgentSession as jest.Mock).getMockImplementation() as
        | SessionFactory
        | undefined;
      expect(defaultFactory).toBeDefined();

      const remoteSubscriberRef: { current: (() => void) | null } = { current: null };
      mockSession.state.getActivity.mockReturnValue({ type: 'connecting' as const });
      mockSession.state.subscribe.mockImplementation((callback: () => void) => {
        remoteSubscriberRef.current = callback;
        callback();
        return () => {};
      });

      (createCloudAgentSession as jest.Mock).mockImplementationOnce(
        (sessionConfig: Parameters<SessionFactory>[0]) => {
          const session = defaultFactory!(sessionConfig);
          mockSession.connect.mockImplementation(() => {
            sessionConfig.onResolved?.({
              type: 'remote',
              kiloSessionId: kiloId(sessionConfig.kiloSessionId),
            });
          });
          return session;
        }
      );

      const remoteConfig = createMockConfig();
      const remoteMgr = createSessionManager(remoteConfig);
      await remoteMgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(remoteConfig.store, remoteMgr.atoms.isLoading)).toBe(true);

      mockSessionCallbacks.onReplayComplete?.();
      expect(atomValue<boolean>(remoteConfig.store, remoteMgr.atoms.isLoading)).toBe(false);

      // Re-arm loading to prove post-replay first-activity still clears (fallback path).
      remoteConfig.store.set(remoteMgr.atoms.isLoading, true);
      mockSession.state.getActivity.mockReturnValue({ type: 'busy' as const });
      remoteSubscriberRef.current!();
      expect(atomValue<boolean>(remoteConfig.store, remoteMgr.atoms.isLoading)).toBe(false);

      remoteMgr.destroy();

      const cloudSubscriberRef: { current: (() => void) | null } = { current: null };
      mockSession.state.getActivity.mockReturnValue({ type: 'connecting' as const });
      mockSession.state.subscribe.mockImplementation((callback: () => void) => {
        cloudSubscriberRef.current = callback;
        callback();
        return () => {};
      });

      (createCloudAgentSession as jest.Mock).mockImplementationOnce(
        (sessionConfig: Parameters<SessionFactory>[0]) => {
          const session = defaultFactory!(sessionConfig);
          mockSession.connect.mockImplementation(() => {
            sessionConfig.onResolved?.({
              type: 'cloud-agent',
              kiloSessionId: kiloId(sessionConfig.kiloSessionId),
              cloudAgentSessionId: cloudAgentId('agent-1'),
            });
          });
          return session;
        }
      );

      const cloudConfig = createMockConfig();
      const cloudMgr = createSessionManager(cloudConfig);
      await cloudMgr.switchSession(kiloId('ses-2'));
      expect(atomValue<boolean>(cloudConfig.store, cloudMgr.atoms.isLoading)).toBe(true);

      mockSession.state.getActivity.mockReturnValue({ type: 'idle' as const });
      cloudSubscriberRef.current!();
      expect(atomValue<boolean>(cloudConfig.store, cloudMgr.atoms.isLoading)).toBe(false);
    });
  });

  describe('updateFetchedAssociatedPr', () => {
    const pr: AssociatedPrData = {
      url: 'https://github.com/test/repo/pull/77',
      number: 77,
      state: 'open',
      title: 'Fix the thing',
      headSha: 'abc123',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      platform: 'github',
      reviewDecision: 'approved',
      reviewDecisionPending: false,
    };

    it('merges associatedPr into fetchedSessionData, preserving other fields', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.updateFetchedAssociatedPr(pr);

      const data = atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData);
      expect(data?.associatedPr).toEqual(pr);
      expect(data?.title).toBe('Test Session');
      expect(data?.gitBranch).toBe('main');
    });

    it('clears associatedPr when passed null', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.updateFetchedAssociatedPr(pr);
      mgr.updateFetchedAssociatedPr(null);

      const data = atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData);
      expect(data?.associatedPr).toBeNull();
    });

    it('is a no-op when there is no current fetched session', () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mgr.updateFetchedAssociatedPr(pr);

      expect(
        atomValue<FetchedSessionData | null>(config.store, mgr.atoms.fetchedSessionData)
      ).toBeNull();
    });
  });

  describe('updateFetchedSessionBranch', () => {
    it('shows the branch a live metadata notification reports for the open chat', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.updateFetchedSessionBranch(kiloId('ses-1'), 'feature/switched');

      const data = atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData);
      expect(data.gitBranch).toBe('feature/switched');
      expect(data.kiloSessionId).toBe(kiloId('ses-1'));
      expect(data.title).toBe('Test Session');
    });

    it('ignores a branch notification for another chat', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.updateFetchedSessionBranch(kiloId('ses-2'), 'feature/other');

      const data = atomValue<FetchedSessionData>(config.store, mgr.atoms.fetchedSessionData);
      expect(data.gitBranch).toBe('main');
    });

    it('is a no-op when there is no current fetched session', () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mgr.updateFetchedSessionBranch(kiloId('ses-1'), 'feature/switched');

      expect(
        atomValue<FetchedSessionData | null>(config.store, mgr.atoms.fetchedSessionData)
      ).toBeNull();
    });
  });

  describe('overlapping switchSession', () => {
    it('connects one transport for concurrent switches to the same session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await Promise.all([mgr.switchSession(kiloId('ses-1')), mgr.switchSession(kiloId('ses-1'))]);

      expect(mockSession.connect).toHaveBeenCalledTimes(1);
    });

    it('first call is abandoned when second starts', async () => {
      let resolveFetch: (val: FetchedSessionData) => void;
      const slowFetch = new Promise<FetchedSessionData>(resolve => {
        resolveFetch = resolve;
      });

      const config = createMockConfig({
        fetchSession: jest
          .fn()
          .mockReturnValueOnce(slowFetch)
          .mockResolvedValue(defaultFetchedSession),
      });
      const mgr = createSessionManager(config);

      const first = mgr.switchSession(kiloId('ses-old'));
      const second = mgr.switchSession(kiloId('ses-new'));

      resolveFetch!(defaultFetchedSession);
      await first;
      await second;

      // Session config should reflect ses-new, not ses-old
      expect(config.fetchSession).toHaveBeenCalledTimes(2);
      const sessionConfig = atomValue<{ sessionId: string } | null>(
        config.store,
        mgr.atoms.sessionConfig
      );
      expect(sessionConfig?.sessionId).toBe('agent-1');
    });

    it('first call does not set atoms after second starts', async () => {
      let resolveFetch: (val: FetchedSessionData) => void;
      const slowFetch = new Promise<FetchedSessionData>(resolve => {
        resolveFetch = resolve;
      });

      const firstSessionData = {
        ...defaultFetchedSession,
        cloudAgentSessionId: cloudAgentId('stale-agent'),
        model: 'stale-model',
      } satisfies FetchedSessionData;

      const config = createMockConfig({
        fetchSession: jest
          .fn()
          .mockReturnValueOnce(slowFetch)
          .mockResolvedValue(defaultFetchedSession),
      });
      const mgr = createSessionManager(config);

      const first = mgr.switchSession(kiloId('ses-old'));
      const second = mgr.switchSession(kiloId('ses-new'));

      resolveFetch!(firstSessionData);
      await first;
      await second;

      expect(atomValue<string | null>(config.store, mgr.atoms.sessionId)).toBe('agent-1');
    });
  });

  describe('send', () => {
    it('keeps queued follow-up sends available while the session is busy', async () => {
      mockSession.state.getActivity.mockReturnValueOnce({ type: 'busy' });
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      expect(atomValue<boolean>(config.store, mgr.atoms.isStreaming)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      mockSession.send.mockResolvedValue(undefined);
      const accepted = await mgr.send({
        payload: {
          type: 'prompt',
          prompt: 'Queue this follow-up',
          mode: 'code',
          model: 'claude-3-5-sonnet',
        },
      });

      expect(accepted).toBe(true);
      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Queue this follow-up',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'claude-3-5-sonnet' },
        },
      });
    });

    it('forwards command mode, model, and variant to a cloud-agent transport', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockResolvedValue(undefined);
      const accepted = await mgr.send({
        payload: {
          type: 'command',
          command: 'compact',
          arguments: '--aggressive',
          mode: 'code',
          model: 'selected/model',
          variant: 'high',
        },
      });

      expect(accepted).toBe(true);
      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'command',
          command: 'compact',
          arguments: '--aggressive',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'selected/model' },
          variant: 'high',
        },
      });
    });

    it('prefers the in-session cloud agent override for a command', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.setCloudAgentModelOverride({ model: 'override/model', variant: 'low' });

      mockSession.send.mockResolvedValue(undefined);
      await mgr.send({
        payload: {
          type: 'command',
          command: 'compact',
          arguments: '',
          mode: 'code',
          model: 'stale/model',
          variant: 'high',
        },
      });

      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'command',
          command: 'compact',
          arguments: '',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'override/model' },
          variant: 'low',
        },
      });
    });

    it('leaves a command without overrides to the stored session default', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockResolvedValue(undefined);
      await mgr.send({ payload: { type: 'command', command: 'help', arguments: '' } });

      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: { type: 'command', command: 'help', arguments: '' },
      });
    });

    it('waits for the expanded command message instead of inserting the command text', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const onOptimisticSend = jest.fn();
      mockSession.send.mockResolvedValue(undefined);

      expect(
        await mgr.send({
          payload: { type: 'command', command: 'review', arguments: 'main' },
          onOptimisticSend,
        })
      ).toBe(true);

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(onOptimisticSend).not.toHaveBeenCalled();
      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: { type: 'command', command: 'review', arguments: 'main' },
      });

      const storage = mockSession.storage!;
      const processor = createChatProcessor(storage);
      const messageId = mockSession.send.mock.calls[0][0].messageId;
      if (!messageId) throw new Error('Command submission did not receive a message id');
      processor.synthesizeQueuedUserMessage({ messageId, sessionId: 'ses-1', content: '' });
      processor.process({
        type: 'message.updated',
        info: stubUserMessage({ id: 'msg_expanded', sessionID: 'ses-1' }),
      });
      processor.process({
        type: 'message.part.updated',
        part: {
          id: 'prt_expanded',
          messageID: 'msg_expanded',
          sessionID: 'ses-1',
          type: 'text',
          text: 'Review the changes against main',
          synthetic: true,
        },
      });

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([
        expect.objectContaining({
          info: expect.objectContaining({ id: 'msg_expanded' }),
          parts: [expect.objectContaining({ text: 'Review the changes against main' })],
        }),
      ]);
    });

    it('restores a command when its transport send fails', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSession.send.mockRejectedValue(new Error('network down'));

      expect(
        await mgr.send({ payload: { type: 'command', command: 'review', arguments: 'main' } })
      ).toBe(false);

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('/review main');
    });

    it('withdraws an ambiguous command draft when the queue confirms its submission', async () => {
      const persistPendingSendConfirmation = jest.fn();
      const clearPendingSendConfirmation = jest.fn();
      const config = createMockConfig({
        persistPendingSendConfirmation,
        clearPendingSendConfirmation,
      });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSession.send.mockRejectedValue(new Error('ECONNRESET'));
      await expect(
        mgr.send({ payload: { type: 'command', command: 'review', arguments: 'main' } })
      ).resolves.toBe(false);
      const messageId = mockSession.send.mock.calls[0][0].messageId;
      if (!messageId || !mockSession.storage)
        throw new Error('Expected command submission and storage');
      expect(persistPendingSendConfirmation).toHaveBeenCalledWith(
        kiloId('ses-1'),
        messageId,
        '/review main'
      );
      createChatProcessor(mockSession.storage).synthesizeQueuedUserMessage({
        messageId,
        sessionId: 'ses-1',
        content: '/review main',
      });
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toEqual({
        messageId,
        text: '/review main',
        sequence: 1,
      });
      expect(clearPendingSendConfirmation).toHaveBeenCalledWith(kiloId('ses-1'), messageId);
    });

    it('keeps a refused command draft across session switches without pending confirmation', async () => {
      const persistPendingSendConfirmation = jest.fn();
      const config = createMockConfig({ persistPendingSendConfirmation });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSession.send.mockRejectedValueOnce(
        Object.assign(new Error('Insufficient credits'), {
          data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 },
        })
      );
      await expect(
        mgr.send({ payload: { type: 'command', command: 'review', arguments: 'main' } })
      ).resolves.toBe(false);
      expect(persistPendingSendConfirmation).not.toHaveBeenCalled();
      await mgr.switchSession(kiloId('ses-2'));
      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('/review main');
    });

    it.each(['queued', 'sent', 'completed'] as const)(
      'keeps a command acknowledged as %s before its transport rejects out of the composer',
      async delivery => {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        let rejectSend: (error: Error) => void = () => {
          throw new Error('Send did not start');
        };
        mockSession.send.mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              rejectSend = reject;
            })
        );
        const sending = mgr.send({
          payload: { type: 'command', command: 'review', arguments: 'main' },
        });
        const messageId = mockSession.send.mock.calls[0][0].messageId;
        const storage = mockSession.storage;
        if (!messageId || !storage) throw new Error('Expected command submission and storage');
        createChatProcessor(storage).synthesizeQueuedUserMessage({
          messageId,
          sessionId: 'ses-1',
          content: '/review main',
        });
        mockSessionCallbacks.onEvent?.({
          type: 'cloud.message.queued',
          messageId,
          content: '/review main',
        });
        if (delivery !== 'queued') {
          storage.deleteMessage(messageId);
          mockSessionCallbacks.onEvent?.({
            type: 'cloud.message.sent',
            messageId,
            turnType: 'command',
          });
        }
        if (delivery === 'completed')
          mockSessionCallbacks.onEvent?.({ type: 'cloud.message.completed', messageId });
        rejectSend(new Error('ECONNRESET'));
        await expect(sending).resolves.toBe(true);
        expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
        expect(storage.getMessageInfo(messageId) !== undefined).toBe(delivery === 'queued');
        await mgr.switchSession(kiloId('ses-2'));
        await mgr.switchSession(kiloId('ses-1'));
        expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
      }
    );

    it.each([false, true])(
      'retires a command draft from a rowless accepted receipt after reopening=%s',
      async reopen => {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        mockSession.send.mockRejectedValueOnce(new Error('ECONNRESET'));
        await expect(
          mgr.send({ payload: { type: 'command', command: 'review', arguments: 'main' } })
        ).resolves.toBe(false);
        const messageId = mockSession.send.mock.calls[0][0].messageId;
        if (!messageId) throw new Error('Expected command submission');
        if (reopen) {
          await mgr.switchSession(kiloId('ses-2'));
          await mgr.switchSession(kiloId('ses-1'));
        }
        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
        mockSessionCallbacks.onEvent?.({
          type: 'cloud.message.sent',
          messageId,
          turnType: 'command',
        });
        expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
        expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toMatchObject({
          messageId,
          text: '/review main',
        });
      }
    );

    it.each([
      { type: 'cloud.message.completed' },
      { type: 'cloud.message.failed', accepted: true },
      { type: 'cloud.message.failed', delivery: 'sent' },
    ] as const)(
      'retires a rowless command draft after reopening from $type $accepted $delivery',
      async receipt => {
        const clearPendingSendConfirmation = jest.fn();
        const config = createMockConfig({ clearPendingSendConfirmation });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        mockSession.send.mockRejectedValueOnce(new Error('ECONNRESET'));
        await expect(
          mgr.send({ payload: { type: 'command', command: 'review', arguments: 'main' } })
        ).resolves.toBe(false);
        const messageId = mockSession.send.mock.calls[0][0].messageId;
        if (!messageId) throw new Error('Expected command submission');
        await mgr.switchSession(kiloId('ses-2'));
        await mgr.switchSession(kiloId('ses-1'));
        expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('/review main');
        mockSessionCallbacks.onEvent?.({ type: 'cloud.message.queued', messageId, content: '' });
        mockSessionCallbacks.onEvent?.(
          receipt.type === 'cloud.message.completed'
            ? { ...receipt, messageId }
            : { ...receipt, messageId, error: 'Runtime failed', reason: 'execution' }
        );
        expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
        expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
        expect(clearPendingSendConfirmation).toHaveBeenCalledWith(kiloId('ses-1'), messageId);
        expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toMatchObject({
          messageId,
          text: '/review main',
        });
        await mgr.switchSession(kiloId('ses-2'));
        await mgr.switchSession(kiloId('ses-1'));
        expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
      }
    );

    it.each([
      {},
      { accepted: false, delivery: 'queued' },
      { accepted: false, delivery: 'sent' },
    ] as const)('retains an unconfirmed command draft for failure %j', async failure => {
      const clearPendingSendConfirmation = jest.fn();
      const config = createMockConfig({ clearPendingSendConfirmation });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSession.send.mockRejectedValueOnce(new Error('ECONNRESET'));
      await mgr.send({ payload: { type: 'command', command: 'review', arguments: 'main' } });
      const messageId = mockSession.send.mock.calls[0][0].messageId;
      if (!messageId) throw new Error('Expected command submission');
      mockSessionCallbacks.onEvent?.({
        type: 'cloud.message.failed',
        messageId,
        error: 'Preparation failed',
        reason: 'execution',
        ...failure,
      });
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('/review main');
      expect(clearPendingSendConfirmation).not.toHaveBeenCalled();
    });

    it.each(['sent', 'completed', 'failed'] as const)(
      'settles a persisted command confirmation loaded after its %s receipt',
      async status => {
        const pendingRead = deferred<readonly { messageId: string; text: string }[]>();
        const clearPendingSendConfirmation = jest.fn();
        const config = createMockConfig({
          readPendingSendConfirmations: () => pendingRead.promise,
          clearPendingSendConfirmation,
        });
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        const messageId = 'msg_command';
        const receipt: NormalizedEvent =
          status === 'sent'
            ? { type: 'cloud.message.sent', messageId, turnType: 'command' }
            : status === 'completed'
              ? { type: 'cloud.message.completed', messageId }
              : {
                  type: 'cloud.message.failed',
                  messageId,
                  accepted: true,
                  error: 'Runtime failed',
                  reason: 'execution',
                };
        mockSessionCallbacks.onEvent?.(receipt);
        pendingRead.resolve([{ messageId, text: '/review main' }]);
        await pendingRead.promise;
        await Promise.resolve();
        await Promise.resolve();
        expect(clearPendingSendConfirmation).toHaveBeenCalledWith(kiloId('ses-1'), messageId);
        expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toMatchObject({
          messageId,
          text: '/review main',
        });
      }
    );

    it('inserts one optimistic row before cloud.message.queued arrives', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockImplementation(() => new Promise(() => {}));
      void mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(1);
      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'claude-3-5-sonnet' },
        },
      });
    });

    it('marks the optimistic row as sending only while the request is pending', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const sendingIds = () =>
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.sendingMessageIds);

      await mgr.switchSession(kiloId('ses-1'));
      expect(sendingIds().size).toBe(0);

      let resolveSend!: () => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise<void>(resolve => {
            resolveSend = resolve;
          })
      );
      const accepted = mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      const [messageId] = mockSession.storage!.getMessageIds();
      expect(messageId).toBeDefined();
      expect([...sendingIds()]).toEqual([messageId]);

      resolveSend();
      await accepted;

      expect(sendingIds().size).toBe(0);
    });

    it('clears the sending mark when the request fails', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockRejectedValue(new Error('network down'));
      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(accepted).toBe(false);
      expect(atomValue<ReadonlySet<string>>(config.store, mgr.atoms.sendingMessageIds).size).toBe(
        0
      );
    });

    it('clears the sending mark and optimistic row when the composer callback throws', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        onOptimisticSend: () => {
          throw new Error('composer callback failed');
        },
      });

      expect(accepted).toBe(false);
      expect(atomValue<ReadonlySet<string>>(config.store, mgr.atoms.sendingMessageIds).size).toBe(
        0
      );
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(mockSession.send).not.toHaveBeenCalled();
    });

    it('queued event does not duplicate or overwrite the optimistic row', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockImplementation(() => new Promise(() => {}));
      void mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      const storage = mockSession.storage;
      expect(storage).not.toBeNull();
      const [messageId] = storage!.getMessageIds();
      expect(messageId).toBeDefined();

      // The server's cloud.message.queued synthesizer must see the optimistic
      // row already present and no-op: the prompt text must stay the optimistic
      // one, not the server echo.
      createChatProcessor(storage!).synthesizeQueuedUserMessage({
        messageId: messageId!,
        sessionId: kiloId('ses-1'),
        content: 'server echo',
      });

      expect(storage!.getMessageIds()).toHaveLength(1);
      expect((storage!.getParts(messageId!)[0] as TextPart).text).toBe('Hello');
    });

    it('marks the optimistic row unconfirmed until the authoritative record wins the id', async () => {
      // Production (ses_f58dc0cebfffJoPUmXs05c76pv): the client's three sends
      // were each accepted ("Sending V2 message to existing session" at
      // 22:25:21.412Z, 22:25:57.431Z, 22:25:59.068Z) while the wrapper's event
      // publications were rejected wholesale (`event_batch_rejected`,
      // rejectedCount 732), so the authoritative `message.updated` for a
      // prompt never landed. The row the client materialises for the prompt
      // must stay marked unconfirmed — the flag the transcript's
      // one-row rendering and typed failure footer key on — and a confirmed
      // record for the same id must win the role and the parts.
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockImplementation(() => new Promise(() => {}));
      void mgr.send({
        payload: { type: 'prompt', prompt: 'Continue', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      const storage = mockSession.storage;
      expect(storage).not.toBeNull();
      const [messageId] = storage!.getMessageIds();
      expect(messageId).toBeDefined();

      // The unconfirmed row carries the marker on the message and on the
      // placeholder text part, exactly as the mobile selector reads it.
      expect(storage!.getMessageInfo(messageId!)).toMatchObject({
        id: messageId!,
        sessionID: kiloId('ses-1'),
        role: 'user',
        agent: '',
        model: { providerID: '', modelID: '' },
        synthetic: true,
      });
      expect(storage!.getMessageInfo(messageId!)).not.toHaveProperty('queuedAt');
      expect(storage!.getParts(messageId!)[0]).toMatchObject({
        id: `${messageId!}-text`,
        type: 'text',
        text: 'Continue',
        synthetic: true,
      });

      // A confirmed record for the id wins: the authoritative update replaces
      // the info wholesale, dropping the unconfirmed marker and with it the
      // transcript's unconfirmed-row treatment. The failed-run delivery state
      // is keyed by that same id — the server honors the `messageId` the client
      // sent, so the failed row and the run that failed it are one row.
      const authoritative = stubUserMessage({
        id: messageId!,
        sessionID: kiloId('ses-1'),
        time: { created: 2 },
        agent: 'test-agent',
        model: { providerID: 'test-provider', modelID: 'test-model' },
      });
      createChatProcessor(storage!).process({ type: 'message.updated', info: authoritative });

      const confirmedInfo = storage!.getMessageInfo(messageId!);
      expect(confirmedInfo).toBe(authoritative);
      expect(confirmedInfo?.role === 'user' ? confirmedInfo.synthetic : undefined).toBeUndefined();

      createChatProcessor(storage!).process({
        type: 'message.part.updated',
        part: {
          id: 'part-real',
          sessionID: kiloId('ses-1'),
          messageID: messageId!,
          type: 'text',
          text: 'Continue',
        },
      });
      expect(storage!.getParts(messageId!)).toMatchObject([{ id: 'part-real' }]);
    });

    it('deletes the optimistic row on transport failure', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(1);

      rejectSend!(new Error('ECONNREFUSED'));
      // Nothing was delivered, so the send reports failure and the caller may
      // keep the prompt as its draft for another attempt.
      await expect(sendPromise).resolves.toBe(false);
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toBeNull();
    });

    it('withdraws the restored prompt once the server confirms the failed send', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const storage = mockSession.storage;
      if (!storage) throw new Error('expected session storage');

      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Delivered late', mode: 'code' },
      });
      const [messageId] = storage.getMessageIds();
      expect(messageId).toBeDefined();

      // The response was lost while the server accepted the message: the row is
      // withdrawn and the caller is told to keep the text.
      rejectSend!(new Error('ECONNRESET'));
      await expect(sendPromise).resolves.toBe(false);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Delivered late');
      expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toBeNull();

      // The confirmed record arrives with the next page: the transcript owns the
      // text now, so the restored draft must go with it. The server keeps the
      // client id, and the row is the client's own synthetic placeholder that the
      // server echoed — the client deleted its row when the send failed.
      storage.upsertMessage(
        stubUserMessage({
          id: messageId!,
          sessionID: kiloId('ses-1'),
          time: { created: 2 },
          agent: 'test-agent',
          model: { providerID: 'test-provider', modelID: 'test-model' },
          synthetic: true,
        })
      );

      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toEqual({
        messageId,
        text: 'Delivered late',
        sequence: 1,
      });
      // The delivered prompt is a send, not a draft: returning offers nothing.
      await mgr.switchSession(kiloId('ses-2'));
      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
    });

    it('keeps the restored prompt while no row carries its message id', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const storage = mockSession.storage;
      if (!storage) throw new Error('expected session storage');

      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Never delivered', mode: 'code' },
      });
      rejectSend!(new Error('ECONNREFUSED'));
      await expect(sendPromise).resolves.toBe(false);

      // A confirmed row under another id is some other message: it says nothing
      // about this prompt, so the draft stays where the caller put it.
      storage.upsertMessage(
        stubUserMessage({
          id: 'msg-someone-else',
          sessionID: kiloId('ses-1'),
          time: { created: 2 },
          agent: 'test-agent',
          model: { providerID: 'test-provider', modelID: 'test-model' },
        })
      );

      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe(
        'Never delivered'
      );
      expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toBeNull();
    });

    it('settles a failed send whose confirmation arrives on a later open', async () => {
      const persisted: { messageId: string; text: string }[] = [];
      const config = createMockConfig({
        readPendingSendConfirmations: async () => [...persisted],
        persistPendingSendConfirmation: (_id, messageId, text) => {
          persisted.push({ messageId, text });
        },
        clearPendingSendConfirmation: (_id, messageId) => {
          persisted.splice(
            persisted.findIndex(entry => entry.messageId === messageId),
            1
          );
        },
      });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Lost response', mode: 'code' },
      });
      const storage = mockSession.storage;
      if (!storage) throw new Error('expected session storage');
      const [messageId] = storage.getMessageIds();
      rejectSend!(new Error('ECONNRESET'));
      await expect(sendPromise).resolves.toBe(false);
      expect(persisted).toEqual([{ messageId, text: 'Lost response' }]);

      // The route that sent it is gone; a fresh manager opens the session and
      // its page carries the row the server had accepted.
      const persisted0 = persisted[0]!.messageId;
      mgr.destroy();
      const reopenedStore = createStore();
      const reopened = createSessionManager({
        ...config,
        store: reopenedStore,
        fetchSnapshotPage: async () =>
          makePage({
            messages: [makePageMessage(persisted[0]!.messageId, kiloId('ses-1'), 'Lost response')],
          }),
      });
      await reopened.switchSession(kiloId('ses-1'));

      // The transcript owns the delivered message, so the restore is withdrawn.
      await new Promise(resolve => setImmediate(resolve));
      expect(atomValue(reopenedStore, reopened.atoms.deliveredFailedPrompt)).toMatchObject({
        messageId: persisted0,
        text: 'Lost response',
      });
      expect(persisted).toEqual([]);
      reopened.destroy();
    });

    it("keeps another failure's cause when a different message settles", async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const storage = mockSession.storage;
      if (!storage) throw new Error('expected session storage');

      // m1 fails with an unknown outcome, so it stays pending.
      let rejectFirst: (error: Error) => void;
      mockSession.send.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          })
      );
      const first = mgr.send({ payload: { type: 'prompt', prompt: 'First', mode: 'code' } });
      const firstId = storage.getMessageIds()[0]!;
      rejectFirst!(new Error('ECONNRESET'));
      await expect(first).resolves.toBe(false);

      // m2 is refused for credits, and that refusal is the session's live cause.
      mockSession.send.mockRejectedValueOnce(
        Object.assign(new Error('Insufficient credits'), {
          data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 },
        })
      );
      await expect(
        mgr.send({ payload: { type: 'prompt', prompt: 'Second', mode: 'code' } })
      ).resolves.toBe(false);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Second');

      // m1's row arrives later: it says nothing about m2's cause, which stays.
      storage.upsertMessage(
        stubUserMessage({
          id: firstId,
          sessionID: kiloId('ses-1'),
          time: { created: 2 },
          agent: 'test-agent',
          model: { providerID: 'test-provider', modelID: 'test-model' },
        })
      );

      expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toMatchObject({
        messageId: firstId,
        text: 'First',
      });
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Second');
    });

    it('keeps the pending record bounded across sessions with no durable hook', async () => {
      // The web manager runs without a durable read, so this map is the only
      // memory of a failed send. Confirm the cap on real outcomes: the oldest
      // session was evicted, the newest survived.
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const sentIds: string[] = [];

      for (let index = 0; index < PENDING_CONFIRMS_CAP + 1; index += 1) {
        await mgr.switchSession(kiloId(`ses-pending-${index}`));
        mockSession.send.mockRejectedValueOnce(new Error('ECONNRESET'));
        const sendFor = mgr.send({
          payload: { type: 'prompt', prompt: `Prompt ${index}`, mode: 'code' },
        });
        const pendingId = mockSession.storage?.getMessageIds().at(-1);
        sentIds.push(pendingId ?? '');
        await expect(sendFor).resolves.toBe(false);
      }

      // The oldest session's row: its record was evicted, so settling is
      // silent.
      await mgr.switchSession(kiloId('ses-pending-0'));
      mockSession.storage?.upsertMessage(
        stubUserMessage({
          id: sentIds[0]!,
          sessionID: kiloId('ses-pending-0'),
          time: { created: 3 },
          agent: 'test-agent',
          model: { providerID: 'test-provider', modelID: 'test-model' },
        })
      );
      expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toBeNull();

      // The newest session survived the cap: its row settles and publishes.
      await mgr.switchSession(kiloId(`ses-pending-${PENDING_CONFIRMS_CAP}`));
      mockSession.storage?.upsertMessage(
        stubUserMessage({
          id: sentIds.at(-1)!,
          sessionID: kiloId(`ses-pending-${PENDING_CONFIRMS_CAP}`),
          time: { created: 4 },
          agent: 'test-agent',
          model: { providerID: 'test-provider', modelID: 'test-model' },
        })
      );
      expect(atomValue(config.store, mgr.atoms.deliveredFailedPrompt)).toMatchObject({
        messageId: sentIds.at(-1),
      });
    });

    it('records no pending confirmation when the server answered with a status', async () => {
      const persistPendingSendConfirmation = jest.fn();
      const config = createMockConfig({ persistPendingSendConfirmation });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockRejectedValueOnce(
        Object.assign(new Error('Rate limited'), {
          data: { code: 'TOO_MANY_REQUESTS', httpStatus: 429 },
        })
      );
      await expect(
        mgr.send({ payload: { type: 'prompt', prompt: 'Busy', mode: 'code' } })
      ).resolves.toBe(false);

      expect(persistPendingSendConfirmation).not.toHaveBeenCalled();
    });

    it('keeps the server reason on the error indicator for an unmapped code', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockRejectedValueOnce(
        Object.assign(new Error('Sandbox eviction in progress'), {
          data: { code: 'SANDBOX_EVICTED', httpStatus: 500 },
        })
      );
      await expect(
        mgr.send({ payload: { type: 'prompt', prompt: 'Still there?', mode: 'code' } })
      ).resolves.toBe(false);

      expect(config.store.get(mgr.atoms.statusIndicator)).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Something went wrong. Please retry in a moment.',
          code: 'generic-error',
          detail: 'Sandbox eviction in progress',
        })
      );
    });

    it('records no pending confirmation for a refusal the server answered', async () => {
      const persistPendingSendConfirmation = jest.fn();
      const config = createMockConfig({ persistPendingSendConfirmation });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockRejectedValueOnce(
        Object.assign(new Error('Insufficient credits'), {
          data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 },
        })
      );
      await expect(
        mgr.send({ payload: { type: 'prompt', prompt: 'No balance', mode: 'code' } })
      ).resolves.toBe(false);

      // A refusal never produced a message, so no confirmation can arrive.
      expect(persistPendingSendConfirmation).not.toHaveBeenCalled();
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('No balance');
    });

    it('removes the optimistic row from the storage that sent it when a switch lands mid-send', async () => {
      const cached = new Map<string, CachedSessionSnapshotPage>();
      const config = createMockConfig({
        writeCachedSnapshotPage: page => cached.set(page.info.id, page),
        readCachedSnapshotPage: async id => cached.get(id) ?? null,
        fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      const storageAtSend = mockSession.storage;
      expect(storageAtSend).not.toBeNull();

      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Draft for A', mode: 'code' },
      });
      const [optimisticId] = storageAtSend!.getMessageIds();
      expect(optimisticId).toBeDefined();

      // Leaving the chat caches its page while the send is still pending.
      await mgr.switchSession(kiloId('ses-2'));
      expect(mockSession.storage).not.toBe(storageAtSend);
      expect(cached.get('ses-1')?.messages.map(message => message.info.id)).toEqual([optimisticId]);

      rejectSend!(new Error('ECONNREFUSED'));
      await expect(sendPromise).resolves.toBe(false);

      // The row belongs to the session that sent it, not to the one now active.
      expect(storageAtSend!.getMessageInfo(optimisticId!)).toBeUndefined();
      expect(cached.get('ses-1')?.messages ?? []).toEqual([]);
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);

      // Returning to the chat paints no prompt the server never received.
      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
    });

    it('records the failed prompt for the session that owned it when a switch lands mid-send', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Draft for A', mode: 'code' },
      });

      await mgr.switchSession(kiloId('ses-2'));
      config.store.set(mgr.atoms.failedPrompt, 'Session B');

      rejectSend!(new Error('ECONNREFUSED'));
      await expect(sendPromise).resolves.toBe(false);

      // The active session keeps its own draft.
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Session B');

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Draft for A');

      // An accepted send from that session consumes the draft.
      mockSession.send.mockResolvedValueOnce(undefined);
      await expect(
        mgr.send({ payload: { type: 'prompt', prompt: 'Draft for A', mode: 'code' } })
      ).resolves.toBe(true);
      await mgr.switchSession(kiloId('ses-2'));
      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
    });

    it('clears the row and restores the draft when the chat is reopened before the send settles', async () => {
      const cached = new Map<string, CachedSessionSnapshotPage>();
      const config = createMockConfig({
        writeCachedSnapshotPage: page => cached.set(page.info.id, page),
        readCachedSnapshotPage: async id => cached.get(id) ?? null,
        fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Draft for A', mode: 'code' },
      });

      // Leaving caches the pending row, and coming back repaints it into the
      // reopened transcript before the send has settled.
      await mgr.switchSession(kiloId('ses-2'));
      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(1);

      rejectSend!(new Error('ECONNREFUSED'));
      await expect(sendPromise).resolves.toBe(false);

      // The chat the user is looking at drops the row and keeps the prompt as
      // its draft; reopening replaced the session, not the chat.
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Draft for A');
      expect(cached.get('ses-1')?.messages ?? []).toEqual([]);

      // A later switch away must not re-cache the row.
      await mgr.switchSession(kiloId('ses-2'));
      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Draft for A');
    });

    it('keeps a confirmed record under the same id when the chat is reopened mid-send', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      const storageAtSend = mockSession.storage;
      expect(storageAtSend).not.toBeNull();
      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Delivered', mode: 'code' },
      });
      const [messageId] = storageAtSend!.getMessageIds();
      expect(messageId).toBeDefined();

      // The server accepted the message before the response was lost, so the
      // reopened chat holds the confirmed record under the id the client sent.
      await mgr.switchSession(kiloId('ses-2'));
      await mgr.switchSession(kiloId('ses-1'));
      const mountedStorage = mockSession.storage;
      if (!mountedStorage) throw new Error('expected session storage');
      mountedStorage.upsertMessage(
        stubUserMessage({
          id: messageId!,
          sessionID: 'ses-1',
          time: { created: 2 },
          agent: 'test-agent',
          model: { providerID: 'test-provider', modelID: 'test-model' },
        })
      );

      rejectSend!(new Error('ECONNRESET'));
      // The server accepted the prompt, so the send succeeded even though the
      // response was lost: the caller keeps its composer empty rather than
      // putting the same text back beside the confirmed row.
      await expect(sendPromise).resolves.toBe(true);

      // Server history stays in the transcript, and a delivered prompt is not
      // also offered as a draft to send twice.
      expect(mountedStorage.getMessageInfo(messageId!)).toBeDefined();
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(1);
    });

    it('does not record a draft when the server confirmed the prompt before the user switched away', async () => {
      const cached = new Map<string, CachedSessionSnapshotPage>();
      const config = createMockConfig({
        writeCachedSnapshotPage: page => cached.set(page.info.id, page),
        readCachedSnapshotPage: async id => cached.get(id) ?? null,
        fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
      });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      // An earlier prompt failed and is recorded as this chat's draft.
      mockSession.send.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(
        mgr.send({ payload: { type: 'prompt', prompt: 'Earlier failure', mode: 'code' } })
      ).resolves.toBe(false);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe(
        'Earlier failure'
      );

      let rejectSend: (error: Error) => void;
      mockSession.send.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSend = reject;
          })
      );
      const sendPromise = mgr.send({
        payload: { type: 'prompt', prompt: 'Delivered', mode: 'code' },
      });
      const storageAtSend = mockSession.storage;
      if (!storageAtSend) throw new Error('expected session storage');
      const messageId = storageAtSend.getMessageIds().at(-1);
      expect(messageId).toBeDefined();

      // The server accepted the prompt before the response was lost.
      storageAtSend.upsertMessage(
        stubUserMessage({
          id: messageId!,
          sessionID: 'ses-1',
          time: { created: 3 },
          agent: 'test-agent',
          model: { providerID: 'test-provider', modelID: 'test-model' },
        })
      );

      // Leaving caches the page and then destroys the session, which clears its
      // storage, so only the cached page still holds the confirmation.
      await mgr.switchSession(kiloId('ses-2'));
      storageAtSend.clear();
      expect(storageAtSend.getMessageInfo(messageId!)).toBeUndefined();
      expect(cached.get('ses-1')?.messages.map(message => message.info.id)).toContain(messageId);

      rejectSend!(new Error('ECONNRESET'));
      // The server accepted the prompt, so this is a sent message, not a draft:
      // the caller must not offer it for a second send.
      await expect(sendPromise).resolves.toBe(true);

      // The delivered prompt consumes the draft: returning offers nothing to resend.
      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
    });

    it('uses cloud-agent model override on send and clears it on switchSession', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.setCloudAgentModelOverride({ model: 'openai/gpt-5', variant: 'high' });
      expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toEqual({
        model: 'openai/gpt-5',
        variant: 'high',
      });

      mockSession.send.mockResolvedValue(undefined);
      await mgr.send({
        payload: {
          type: 'prompt',
          prompt: 'use override',
          mode: 'code',
          // Stale composer payload must not win over the manager override.
          model: 'stale/composer-model',
          variant: 'stale',
        },
      });

      expect(mockSession.send).toHaveBeenLastCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'use override',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'openai/gpt-5' },
          variant: 'high',
        },
      });

      await mgr.switchSession(kiloId('ses-2'));
      expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toBeNull();
    });

    it('lets a runtime agent pin beat the explicit cloud override and payload on send', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          runtimeAgents: [
            { slug: 'locked-bot', name: 'Locked Bot', model: 'openai/gpt-5', variant: 'high' },
            { slug: 'plain-bot', name: 'Plain Bot', model: 'anthropic/claude-sonnet-4' },
          ],
        }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSession.send.mockResolvedValue(undefined);
      const override = { model: 'override/model', variant: 'low' };
      mgr.setCloudAgentModelOverride(override);

      await mgr.send({
        payload: {
          type: 'prompt',
          prompt: 'pinned send',
          mode: 'locked-bot',
          model: 'payload/model',
          variant: 'payload-variant',
        },
      });

      expect(mockSession.send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          payload: {
            type: 'prompt',
            prompt: 'pinned send',
            mode: 'locked-bot',
            model: { providerID: 'kilo', modelID: 'openai/gpt-5' },
            variant: 'high',
          },
        })
      );
      // The pin must not consume the user's override: leaving the agent restores it.
      expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toEqual(override);

      await mgr.send({
        payload: {
          type: 'command',
          command: 'review',
          arguments: 'main',
          mode: 'locked-bot',
          model: 'payload/model',
          variant: 'payload-variant',
        },
      });
      expect(mockSession.send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          payload: {
            type: 'command',
            command: 'review',
            arguments: 'main',
            mode: 'locked-bot',
            model: { providerID: 'kilo', modelID: 'openai/gpt-5' },
            variant: 'high',
          },
        })
      );
      expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toEqual(override);

      await mgr.send({
        payload: {
          type: 'prompt',
          prompt: 'pinned without variant',
          mode: 'plain-bot',
          model: 'payload/model',
          variant: 'payload-variant',
        },
      });
      const noVariantPayload = mockSession.send.mock.calls.at(-1)?.[0].payload;
      expect(noVariantPayload).toEqual({
        type: 'prompt',
        prompt: 'pinned without variant',
        mode: 'plain-bot',
        model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
      });
      expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toEqual(override);

      await mgr.send({
        payload: { type: 'prompt', prompt: 'left the pin', mode: 'code' },
      });
      expect(mockSession.send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          payload: {
            type: 'prompt',
            prompt: 'left the pin',
            mode: 'code',
            model: { providerID: 'kilo', modelID: 'override/model' },
            variant: 'low',
          },
        })
      );
    });

    it('sends only the explicit remote override and omits stale session model fields after clear', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const override = {
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      } as const;

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mgr.setRemoteModelOverride(override);
      mockSession.send.mockResolvedValue(undefined);

      await mgr.send({
        payload: {
          type: 'prompt',
          prompt: 'with override',
          mode: 'code',
          model: 'stale-session-model',
          variant: 'stale-session-variant',
        },
      });

      expect(mockSession.send).toHaveBeenLastCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'with override',
          mode: 'code',
          model: override.selection.model,
          variant: 'high',
        },
        remoteModelOverride: override,
      });

      mgr.setRemoteModelOverride(null);
      await mgr.send({
        payload: {
          type: 'prompt',
          prompt: 'without override',
          mode: 'code',
          model: 'stale-session-model',
          variant: 'stale-session-variant',
        },
      });

      expect(mockSession.send).toHaveBeenLastCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'without override',
          mode: 'code',
        },
      });
    });

    it('keeps remote command reconciliation unchanged', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.send.mockResolvedValue(undefined);

      await mgr.send({ payload: { type: 'command', command: 'review', arguments: 'main' } });

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([
        expect.objectContaining({ parts: [expect.objectContaining({ text: '/review main' })] }),
      ]);
    });

    it('persists one optimistic row for remote sessions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mockSession.send.mockResolvedValue(undefined);
      await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code' },
      });
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(1);
    });

    it('remote retarget keeps one row when the CLI assigns its own id', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      // The retarget runs in the live phase, after the snapshot replay ends.
      mockSessionCallbacks.onReplayComplete?.();

      mockSession.send.mockImplementation(() => new Promise(() => {}));
      void mgr.send({ payload: { type: 'prompt', prompt: 'Hello', mode: 'code' } });

      const storage = mockSession.storage;
      expect(storage).not.toBeNull();
      expect(storage!.getMessageIds()).toHaveLength(1);
      const [optimisticId] = storage!.getMessageIds();

      // Old CLI: it ignores our messageId and materializes the user message
      // under its own id. The manager retargets the optimistic row.
      const authoritative = stubUserMessage({
        id: 'cli-assigned-id',
        sessionID: kiloId('ses-1'),
        time: { created: 2 },
        agent: 'test-agent',
        model: { providerID: 'test-provider', modelID: 'test-model' },
      });
      storage!.upsertMessage(authoritative);
      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: authoritative,
      } as NormalizedEvent);

      const ids = storage!.getMessageIds();
      expect(ids).toHaveLength(1);
      expect(ids[0]).toBe('cli-assigned-id');
      expect(ids).not.toContain(optimisticId);
    });

    it('keeps the optimistic row when a queue snapshot omits the in-flight id', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mockSession.send.mockImplementation(() => new Promise(() => {}));
      void mgr.send({ payload: { type: 'prompt', prompt: 'Hello', mode: 'code' } });

      const storage = mockSession.storage;
      expect(storage).not.toBeNull();
      expect(storage!.getMessageIds()).toHaveLength(1);
      const [optimisticId] = storage!.getMessageIds();

      // A root FIFO snapshot omits the in-flight send and the just-started
      // message. It must not delete the optimistic row; only the authoritative
      // `message.updated` retarget reconciles it.
      mockSessionCallbacks.onEvent?.({
        type: 'queue.changed',
        sessionId: kiloId('ses-1'),
        queued: [],
      } as NormalizedEvent);

      expect(storage!.getMessageIds()).toContain(optimisticId);
    });

    it('keeps the optimistic row when a child-session queue snapshot arrives', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mockSession.send.mockImplementation(() => new Promise(() => {}));
      void mgr.send({ payload: { type: 'prompt', prompt: 'Hello', mode: 'code' } });

      const storage = mockSession.storage;
      expect(storage).not.toBeNull();
      expect(storage!.getMessageIds()).toHaveLength(1);
      const [optimisticId] = storage!.getMessageIds();

      // A child/subagent snapshot must not delete the root session's row.
      mockSessionCallbacks.onEvent?.({
        type: 'queue.changed',
        sessionId: kiloId('child-ses-1'),
        queued: [],
      } as NormalizedEvent);

      expect(storage!.getMessageIds()).toContain(optimisticId);
    });

    it('keeps the optimistic row when a historical message.updated arrives during replay', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mockSession.send.mockImplementation(() => new Promise(() => {}));
      void mgr.send({ payload: { type: 'prompt', prompt: 'Hello', mode: 'code' } });

      const storage = mockSession.storage;
      expect(storage).not.toBeNull();
      expect(storage!.getMessageIds()).toHaveLength(1);
      const [optimisticId] = storage!.getMessageIds();

      // The manager is still replaying (`remoteHistoryReplaying` stays true
      // until onReplayComplete), so a historical user message must not
      // retarget-delete the in-flight optimistic row.
      const historical = stubUserMessage({
        id: 'historical-id',
        sessionID: kiloId('ses-1'),
        time: { created: 1 },
        agent: 'test-agent',
        model: { providerID: 'test-provider', modelID: 'test-model' },
      });
      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: historical,
      } as NormalizedEvent);

      expect(storage!.getMessageIds()).toContain(optimisticId);
    });

    it('leaves storage empty and sets error indicator + failedPrompt on failure', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockRejectedValue(new Error('ECONNREFUSED'));
      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(accepted).toBe(false);
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Connection lost. Please retry in a moment.',
          code: 'connection-lost',
        })
      );
    });

    it('sets structured billing state for prompt and command failures, then clears it with the restored prompt', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const billingFailure = {
        code: 'COMPUTE_STOPPING',
        payer: { type: 'org', id: 'org-1' },
        retryable: true,
      };
      mockSession.send.mockRejectedValueOnce({ data: { billingFailure } });

      await expect(
        mgr.send({
          payload: {
            type: 'prompt',
            prompt: 'Retry this',
            mode: 'code',
            model: 'claude-3-5-sonnet',
          },
        })
      ).resolves.toBe(false);
      expect(atomValue(config.store, mgr.atoms.billingFailure)).toEqual(billingFailure);
      expect(atomValue(config.store, mgr.atoms.failedPrompt)).toBe('Retry this');

      mockSession.send.mockResolvedValueOnce(undefined);
      await expect(
        mgr.send({
          payload: {
            type: 'prompt',
            prompt: 'Retry this',
            mode: 'code',
            model: 'claude-3-5-sonnet',
          },
        })
      ).resolves.toBe(true);
      expect(atomValue(config.store, mgr.atoms.billingFailure)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.failedPrompt)).toBeNull();

      mockSession.send.mockRejectedValueOnce({ data: { billingFailure } });
      await mgr.send({ payload: { type: 'command', command: 'help', arguments: '' } });
      expect(atomValue(config.store, mgr.atoms.billingFailure)).toEqual(billingFailure);
      expect(atomValue(config.store, mgr.atoms.failedPrompt)).toBe('/help');
    });

    it('shows streamed billing failure details and clears them when a new message starts', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const billingFailure = {
        code: 'INSUFFICIENT_CREDITS' as const,
        payer: { type: 'org' as const, id: 'org-1' },
        retryable: true,
        remainingMicrodollars: 4_000_000,
        minimumRequiredMicrodollars: 5_000_000,
      };
      mockSessionCallbacks.onEvent?.({
        type: 'cloud.message.failed',
        messageId: 'm1',
        reason: 'execution',
        error: 'Sandbox billing requires additional credits',
        accepted: true,
        billingFailure,
      });
      expect(atomValue(config.store, mgr.atoms.billingFailure)).toEqual(billingFailure);
      mockSessionCallbacks.onEvent?.({ type: 'cloud.message.queued', messageId: 'm2' });
      expect(atomValue(config.store, mgr.atoms.billingFailure)).toBeNull();
      mgr.destroy();
    });

    it('clears structured billing state for a normal failure and on reset', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSession.send.mockRejectedValue({
        data: {
          billingFailure: {
            code: 'BILLING_UNAVAILABLE',
            payer: { type: 'user', id: 'user-1' },
            retryable: true,
          },
        },
      });
      await mgr.send({
        payload: { type: 'prompt', prompt: 'First', mode: 'code', model: 'claude-3-5-sonnet' },
      });
      mockSession.send.mockRejectedValueOnce(new Error('ordinary failure'));
      await mgr.send({
        payload: { type: 'prompt', prompt: 'Second', mode: 'code', model: 'claude-3-5-sonnet' },
      });
      expect(atomValue(config.store, mgr.atoms.billingFailure)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.failedPrompt)).toBe('Second');
      mgr.destroy();
      expect(atomValue(config.store, mgr.atoms.billingFailure)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.failedPrompt)).toBeNull();
    });

    it.each(['success', 'billing failure'] as const)(
      'ignores stale %s state after switching sessions mid-send',
      async outcome => {
        let settleSend: ((value?: unknown) => void) | undefined;
        const pendingSend = new Promise((resolve, reject) => {
          settleSend = outcome === 'success' ? resolve : reject;
        });
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        mockSession.send.mockReturnValueOnce(pendingSend);

        const send = mgr.send({
          payload: { type: 'prompt', prompt: 'Session A', mode: 'code' },
        });
        await mgr.switchSession(kiloId('ses-2'));
        config.store.set(mgr.atoms.failedPrompt, 'Session B');
        config.store.set(mgr.atoms.billingFailure, {
          code: 'COMPUTE_STOPPING',
          payer: { type: 'user', id: 'user-b' },
          retryable: true,
        });

        settleSend?.(
          outcome === 'success'
            ? undefined
            : {
                data: {
                  billingFailure: {
                    code: 'BILLING_UNAVAILABLE',
                    payer: { type: 'user', id: 'user-a' },
                    retryable: true,
                  },
                },
              }
        );
        await send;

        expect(atomValue(config.store, mgr.atoms.failedPrompt)).toBe('Session B');
        expect(atomValue(config.store, mgr.atoms.billingFailure)).toEqual({
          code: 'COMPUTE_STOPPING',
          payer: { type: 'user', id: 'user-b' },
          retryable: true,
        });
      }
    );

    it('restores the prompt and explains how to recover from unavailable-model rejection', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockRejectedValue(
        Object.assign(new Error('Selected model is not available for this cloud agent session'), {
          data: { code: 'BAD_REQUEST', httpStatus: 400 },
        })
      );
      const onModelUnavailable = jest.fn();
      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'removed-model' },
        onModelUnavailable,
      });

      expect(accepted).toBe(false);
      expect(onModelUnavailable).toHaveBeenCalledTimes(1);
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toEqual(
        expect.objectContaining({
          type: 'error',
          message:
            'Selected model is unavailable for Cloud Agent. Choose another available model or select a different agent, then try again.',
          code: 'selected-model-unavailable',
        })
      );
    });

    it('calls onSendFailed with prompt on failure', async () => {
      const onSendFailed = jest.fn();
      const config = createMockConfig({ onSendFailed });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const error = new Error('fail');
      mockSession.send.mockRejectedValue(error);
      await mgr.send({
        payload: { type: 'prompt', prompt: 'My prompt', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(onSendFailed).toHaveBeenCalledWith(
        'My prompt',
        'Connection failed. Please retry in a moment.',
        error
      );
    });

    it('preserves disconnected status indicator when send fails after transport disconnect', async () => {
      const onSendFailed = jest.fn();
      const config = createMockConfig({ onSendFailed });
      const mgr = createSessionManager(config);

      mockSession.state.getStatus.mockReturnValue({ type: 'disconnected' });
      await mgr.switchSession(kiloId('ses-1'));

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
      const disconnectedIndicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(disconnectedIndicator).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Agent connection lost',
          code: 'agent-connection-lost',
        })
      );

      mockSession.send.mockRejectedValue(new Error('Transport disconnected'));
      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'My prompt', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(accepted).toBe(false);
      expect(onSendFailed).toHaveBeenCalledWith('My prompt', expect.any(String), expect.any(Error));
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('My prompt');
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(0);
      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Agent connection lost',
          code: 'agent-connection-lost',
        })
      );
    });

    it('paints a classified send failure even while the agent status is disconnected', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.state.getStatus.mockReturnValue({ type: 'disconnected' });
      await mgr.switchSession(kiloId('ses-1'));

      const error = Object.assign(new Error('Insufficient credits: $1 minimum required'), {
        data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 },
      });
      mockSession.send.mockRejectedValue(error);
      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'My prompt', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(accepted).toBe(false);
      expect(
        atomValue<{ type: string; message: string; code?: string } | null>(
          config.store,
          mgr.atoms.statusIndicator
        )
      ).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Insufficient credits. Please add at least $1 to continue using Cloud Agent.',
          code: 'insufficient-credits',
        })
      );
    });

    it('refreshes retry details without a type transition and clears the warning on idle', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      for (const [attempt, message] of [
        [1, 'Overloaded'],
        [1, 'Rate limited'],
        [2, 'Rate limited'],
      ] as const) {
        mockSession.state.getActivity.mockReturnValue({ type: 'retrying', attempt, message });
        notifyStateChange?.();
        expect(config.store.get(mgr.atoms.statusIndicator)).toEqual(
          expect.objectContaining({ type: 'warning', message: `Retrying… ${message}` })
        );
      }
      const indicator = config.store.get(mgr.atoms.statusIndicator);
      notifyStateChange?.();
      expect(config.store.get(mgr.atoms.statusIndicator)).toBe(indicator);
      mockSession.state.getActivity.mockReturnValue({ type: 'idle' });
      notifyStateChange?.();
      expect(config.store.get(mgr.atoms.statusIndicator)).toBeNull();
      mgr.destroy();
    });

    it('keeps an error indicator raised during a retry when activity returns to idle', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.state.getActivity.mockReturnValue({
        type: 'retrying',
        attempt: 1,
        message: 'Overloaded',
      });
      notifyStateChange?.();
      mockSession.state.getStatus.mockReturnValue({ type: 'error', message: 'Provider failed' });
      notifyStateChange?.();
      expect(config.store.get(mgr.atoms.statusIndicator)).toEqual(
        expect.objectContaining({ type: 'error', message: 'Provider failed' })
      );

      mockSession.state.getActivity.mockReturnValue({ type: 'idle' });
      notifyStateChange?.();
      expect(config.store.get(mgr.atoms.statusIndicator)).toEqual(
        expect.objectContaining({ type: 'error', message: 'Provider failed' })
      );
      mgr.destroy();
    });

    it('clears disconnected error and indicator after the transport reconnects', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.state.getStatus.mockReturnValue({ type: 'disconnected' });
      mockSessionCallbacks.onError?.('Connection to agent lost');
      notifyStateChange?.();

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe(
        'Connection to agent lost'
      );
      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Agent connection lost',
          code: 'agent-connection-lost',
        })
      );

      mockSession.state.getStatus.mockReturnValue({ type: 'idle' });
      notifyStateChange?.();

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toBeNull();
    });

    it('passes variant through to session.send', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockResolvedValue(undefined);
      await mgr.send({
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: 'claude-3-5-sonnet',
          variant: 'high',
        },
      });

      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'claude-3-5-sonnet' },
          variant: 'high',
        },
      });
    });

    it('passes canonical document attachments through to session.send', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const attachments = {
        path: '12345678-1234-4234-9234-123456789abc',
        files: ['87654321-4321-4321-8321-cba987654321.md'],
      };

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockResolvedValue(undefined);
      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachments,
      });

      expect(accepted).toBe(true);
      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'claude-3-5-sonnet' },
        },
        attachments,
      });
    });

    it('records the cloud-agent upload path in the optimistic file part url for cancel-restore', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const attachments = {
        path: '12345678-1234-4234-9234-123456789abc',
        files: ['87654321-4321-4321-8321-cba987654321.md'],
      };

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockImplementation(() => new Promise(() => {}));
      void mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachments,
      });

      const storage = mockSession.storage;
      expect(storage).not.toBeNull();
      const [messageId] = storage!.getMessageIds();
      expect(messageId).toBeDefined();
      const filePart = storage!.getParts(messageId!).find(part => part.type === 'file') as
        | FilePart
        | undefined;
      expect(filePart?.url).toBe(`cloud-agent://${attachments.path}/${attachments.files[0]}`);
      expect(filePart?.filename).toBe(attachments.files[0]);
    });

    it('rejects canonical attachments for resolved remote sessions before transport send', async () => {
      const onSendFailed = jest.fn();
      const config = createMockConfig({ onSendFailed });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachments: {
          path: '12345678-1234-4234-9234-123456789abc',
          files: ['87654321-4321-4321-8321-cba987654321.md'],
        },
      });

      expect(accepted).toBe(false);
      expect(mockSession.send).not.toHaveBeenCalled();
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(onSendFailed).toHaveBeenCalledWith(
        'Hello',
        'Connection failed. Please retry in a moment.',
        expect.any(Error)
      );
    });

    it('rejects canonical attachments for resolved read-only sessions before transport send', async () => {
      const onSendFailed = jest.fn();
      const config = createMockConfig({ onSendFailed });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'read-only', kiloSessionId: kiloId('ses-1') });

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachments: {
          path: '12345678-1234-4234-9234-123456789abc',
          files: ['87654321-4321-4321-8321-cba987654321.md'],
        },
      });

      expect(accepted).toBe(false);
      expect(mockSession.send).not.toHaveBeenCalled();
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(onSendFailed).toHaveBeenCalledWith(
        'Hello',
        'Connection failed. Please retry in a moment.',
        expect.any(Error)
      );
    });

    it('omits variant when not provided (backward compat)', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSession.send.mockResolvedValue(undefined);
      await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'claude-3-5-sonnet' },
        },
      });
    });

    it('without active session sets error indicator', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
      });

      expect(accepted).toBe(false);
      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Connection failed. Please retry in a moment.',
          code: 'connection-failed',
        })
      );
    });
  });

  describe('message filtering', () => {
    it('tracks child lifecycle status independently from root activity and clears it on switch', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-root'));
      const childStatus = () => config.store.get(mgr.atoms.childSessionStatus)('ses-child');
      const rootStatus = () => config.store.get(mgr.atoms.childSessionStatus)('ses-root');
      expect(childStatus()).toBeUndefined();
      mockSessionCallbacks.onEvent?.({
        type: 'session.status',
        sessionId: 'ses-child',
        status: { type: 'busy' },
      });
      expect(childStatus()).toEqual({ type: 'busy' });
      expect(config.store.get(mgr.atoms.isStreaming)).toBe(false);
      mockSessionCallbacks.onEvent?.({
        type: 'session.status',
        sessionId: 'ses-root',
        status: { type: 'idle' },
      });
      expect(rootStatus()).toBeUndefined();
      expect(childStatus()).toEqual({ type: 'busy' });
      mockSessionCallbacks.onEvent?.({
        type: 'session.status',
        sessionId: 'ses-child',
        status: { type: 'idle' },
      });
      expect(childStatus()).toEqual({ type: 'idle' });
      await mgr.switchSession(kiloId('ses-other'));
      expect(childStatus()).toBeUndefined();
    });

    it('clears a stale child error when that child starts again', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-root'));
      mockSessionCallbacks.onChildSessionError?.('ses-child', 'Synthetic failure');
      expect(config.store.get(mgr.atoms.childSessionError)('ses-child')).toBe('Synthetic failure');
      mockSessionCallbacks.onEvent?.({
        type: 'session.status',
        sessionId: 'ses-child',
        status: { type: 'busy' },
      });
      expect(config.store.get(mgr.atoms.childSessionError)('ses-child')).toBeNull();
    });

    it('main chat excludes child messages even if child session.created never arrived', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const rootMessage = createStoredMessage('msg-root', 'ses-root', 'assistant');
      const childMessage = createStoredMessage('msg-child', 'child-1', 'assistant');

      mockSession.connect.mockImplementation(() => {
        const storage = mockSession.storage;
        if (!storage) throw new Error('expected session storage');
        storage.upsertMessage(rootMessage.info);
        storage.upsertMessage(childMessage.info);
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));

      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(rootMessage.info);
      latestStorage.upsertMessage(childMessage.info);

      expect(atomValue(config.store, mgr.atoms.messagesList)).toEqual([rootMessage]);
      expect(atomValue(config.store, mgr.atoms.messagesList)).not.toContainEqual(childMessage);
    });

    it('main chat includes only root-session messages for the active kiloSessionId', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const activeRootMessage = createStoredMessage('msg-active', 'ses-active', 'user');
      const staleRootMessage = createStoredMessage('msg-stale', 'ses-other', 'assistant');
      const childMessage = createStoredMessage('msg-child', 'child-2', 'assistant');

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-active' });
      });

      await mgr.switchSession(kiloId('ses-active'));

      if (!latestStorage) throw new Error('expected session storage');

      latestStorage.upsertMessage(activeRootMessage.info);
      latestStorage.upsertMessage(staleRootMessage.info);
      latestStorage.upsertMessage(childMessage.info);

      expect(atomValue(config.store, mgr.atoms.messagesList)).toEqual([activeRootMessage]);
    });

    it('childMessages still returns only the requested child session messages', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const childOneFirst = createStoredMessage('msg-child-1a', 'child-1', 'assistant');
      const rootMessage = createStoredMessage('msg-root', 'ses-root', 'assistant');
      const childTwo = createStoredMessage('msg-child-2', 'child-2', 'assistant');
      const childOneSecond = createStoredMessage('msg-child-1b', 'child-1', 'user');

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));

      if (!latestStorage) throw new Error('expected session storage');

      latestStorage.upsertMessage(childOneFirst.info);
      latestStorage.upsertMessage(rootMessage.info);
      latestStorage.upsertMessage(childTwo.info);
      latestStorage.upsertMessage(childOneSecond.info);

      const childMessages = atomValue<(childSessionId: string) => unknown[]>(
        config.store,
        mgr.atoms.childMessages
      );

      expect(childMessages('child-1')).toEqual([childOneFirst, childOneSecond]);
    });
  });

  describe('StoredMessage memoization', () => {
    it('completed rows keep object identity across a delta on another row', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const completed = createStoredMessage('msg-completed', 'ses-root', 'assistant');
      const streaming = createStoredMessage('msg-streaming', 'ses-root', 'assistant');
      const completedPart = stubTextPart({
        id: 'part-completed',
        sessionID: 'ses-root',
        messageID: completed.info.id,
        text: 'done',
      });
      const streamingPart = stubTextPart({
        id: 'part-streaming',
        sessionID: 'ses-root',
        messageID: streaming.info.id,
        text: 'hel',
      });

      latestStorage.upsertMessage(completed.info);
      latestStorage.upsertMessage(streaming.info);
      latestStorage.upsertPart(completed.info.id, completedPart);
      latestStorage.upsertPart(streaming.info.id, streamingPart);

      const before = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const completedBefore = before.find(m => m.info.id === completed.info.id);
      expect(completedBefore).toBeDefined();
      const streamingBefore = before.find(m => m.info.id === streaming.info.id);
      expect(streamingBefore).toBeDefined();

      // A delta on the streaming row must not rebuild the completed row.
      latestStorage.applyPartDelta(streaming.info.id, streamingPart.id, 'text', 'lo');

      const after = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const completedAfter = after.find(m => m.info.id === completed.info.id);
      expect(completedAfter).toBeDefined();
      expect(completedAfter).toBe(completedBefore);

      // The streaming row must rebuild (new object, updated text). This proves
      // `partsRevision` drove the recompute: `applyPartDelta` changes neither
      // `messageIds`, `messages`, nor the `parts` map reference, so without
      // reading `partsRevision` the atom would return the stale array and this
      // assertion would fail.
      const streamingAfter = after.find(m => m.info.id === streaming.info.id);
      expect(streamingAfter).toBeDefined();
      expect(streamingAfter).not.toBe(streamingBefore);
      expect((streamingAfter?.parts[0] as TextPart | undefined)?.text).toBe('hello');
    });

    it('a row-only update republishes the list without touching the unrelated row', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const updated = createStoredMessage('msg-updated', 'ses-root', 'assistant', 1);
      const untouched = createStoredMessage('msg-untouched', 'ses-root', 'assistant', 2);
      latestStorage.upsertMessage(updated.info);
      latestStorage.upsertMessage(untouched.info);

      const before = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const updatedBefore = before.find(m => m.info.id === updated.info.id);
      const untouchedBefore = before.find(m => m.info.id === untouched.info.id);
      if (updatedBefore?.info.role !== 'assistant') throw new Error('expected an assistant row');

      // A `message.updated` that only rewrites the row's own fields stores a new
      // info object and leaves every parts array alone. Without a messages
      // revision read, the stable messages map would make the atom return the
      // stale array and the new cost would never reach the reader.
      latestStorage.upsertMessage({ ...updatedBefore.info, cost: 7 });

      const after = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const updatedAfter = after.find(m => m.info.id === updated.info.id);
      const untouchedAfter = after.find(m => m.info.id === untouched.info.id);
      if (updatedAfter?.info.role !== 'assistant') throw new Error('expected an assistant row');

      expect(updatedAfter.info.cost).toBe(7);
      expect(updatedAfter).not.toBe(updatedBefore);
      expect(untouchedAfter).toBe(untouchedBefore);
      expect(atomValue<number>(config.store, mgr.atoms.totalCost)).toBe(8);
    });

    it('a no-parts row keeps object identity across a delta on another row', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const noParts = createStoredMessage('msg-no-parts', 'ses-root', 'assistant');
      const withParts = createStoredMessage('msg-with-parts', 'ses-root', 'assistant');
      const withPartsPart = stubTextPart({
        id: 'part-with-parts',
        sessionID: 'ses-root',
        messageID: withParts.info.id,
        text: 'hel',
      });

      // The no-parts row gets a message but no parts entry, so the memo must
      // fall back to the shared EMPTY_PARTS sentinel.
      latestStorage.upsertMessage(noParts.info);
      latestStorage.upsertMessage(withParts.info);
      latestStorage.upsertPart(withParts.info.id, withPartsPart);

      const before = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const noPartsBefore = before.find(m => m.info.id === noParts.info.id);
      expect(noPartsBefore).toBeDefined();

      // A delta on the other row bumps `partsRevision` and recomputes the list.
      latestStorage.applyPartDelta(withParts.info.id, withPartsPart.id, 'text', 'lo');

      const after = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const noPartsAfter = after.find(m => m.info.id === noParts.info.id);
      expect(noPartsAfter).toBeDefined();

      // The no-parts row must keep object identity. If EMPTY_PARTS were a
      // fresh `[]` per recompute, `cached.parts === parts` would fail and this
      // row would rebuild a new StoredMessage on every partsRevision bump.
      expect(noPartsAfter).toBe(noPartsBefore);
    });

    it('childMessagesAtom recomputes after a child-row part delta', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const child = createStoredMessage('msg-child', 'child-1', 'assistant');
      const childPart = stubTextPart({
        id: 'part-child',
        sessionID: 'child-1',
        messageID: child.info.id,
        text: 'hel',
      });

      latestStorage.upsertMessage(child.info);
      latestStorage.upsertPart(child.info.id, childPart);

      const childMessagesBefore = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect((childMessagesBefore('child-1')[0]?.parts[0] as TextPart | undefined)?.text).toBe(
        'hel'
      );

      latestStorage.applyPartDelta(child.info.id, childPart.id, 'text', 'lo');

      const childMessagesAfter = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );

      // A changed child row must emit a new getter so the drawer's
      // subscription re-renders. Reuse is keyed on the non-root row signature,
      // so this child part delta forces a new function.
      expect(childMessagesAfter).not.toBe(childMessagesBefore);
      expect((childMessagesAfter('child-1')[0]?.parts[0] as TextPart | undefined)?.text).toBe(
        'hello'
      );
    });

    it('keeps unchanged sibling child arrays stable across another child-part delta', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const childOne = createStoredMessage('msg-child-1', 'child-1', 'assistant');
      const childOnePart = stubTextPart({
        id: 'part-child-1',
        sessionID: 'child-1',
        messageID: childOne.info.id,
        text: 'hel',
      });
      const childTwo = createStoredMessage('msg-child-2', 'child-2', 'assistant');
      const childTwoPart = stubTextPart({
        id: 'part-child-2',
        sessionID: 'child-2',
        messageID: childTwo.info.id,
        text: 'sibling',
      });

      latestStorage.upsertMessage(childOne.info);
      latestStorage.upsertPart(childOne.info.id, childOnePart);
      latestStorage.upsertMessage(childTwo.info);
      latestStorage.upsertPart(childTwo.info.id, childTwoPart);

      const before = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      const childOneBefore = before('child-1');
      const childTwoBefore = before('child-2');
      expect(childOneBefore).toHaveLength(1);
      expect(childTwoBefore).toHaveLength(1);
      expect(before('child-missing')).toBe(before('child-other-missing'));

      latestStorage.applyPartDelta(childOne.info.id, childOnePart.id, 'text', 'lo');

      const after = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(after).not.toBe(before);
      const childOneAfter = after('child-1');
      expect(childOneAfter).not.toBe(childOneBefore);
      expect((childOneAfter[0]?.parts[0] as TextPart | undefined)?.text).toBe('hello');
      expect(after('child-2')).toBe(childTwoBefore);
      expect(after('child-missing')).toBe(before('child-missing'));
    });

    it('keeps the childMessages getter and child rows stable across root-row deltas', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const child = createStoredMessage('msg-child', 'child-1', 'assistant');
      const childPart = stubTextPart({
        id: 'part-child',
        sessionID: 'child-1',
        messageID: child.info.id,
        text: 'child text',
      });
      const root = createStoredAssistantMessage('msg-root', 'ses-root');
      const rootPart = stubTextPart({
        id: 'part-root',
        sessionID: 'ses-root',
        messageID: root.info.id,
        text: 'hel',
      });

      latestStorage.upsertMessage(child.info);
      latestStorage.upsertPart(child.info.id, childPart);
      latestStorage.upsertMessage(root.info);
      latestStorage.upsertPart(root.info.id, rootPart);

      const before = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );

      latestStorage.applyPartDelta(root.info.id, rootPart.id, 'text', 'lo');

      const afterDelta = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(afterDelta).toBe(before);
      expect((afterDelta('child-1')[0]?.parts[0] as TextPart | undefined)?.text).toBe('child text');

      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-root', 'ses-root', {
          time: { created: 1, completed: 2 },
        }).info
      );

      const afterInfo = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(afterInfo).toBe(before);

      latestStorage.upsertMessage(createStoredAssistantMessage('msg-root-2', 'ses-root').info);

      const afterInsert = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(afterInsert).toBe(before);
    });

    it('keeps static rows and the completed row stable while the streaming row moves', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const completed = createStoredAssistantMessage('msg-completed', 'ses-root', {
        time: { created: 1, completed: 2 },
      });
      const streaming = createStoredAssistantMessage('msg-streaming', 'ses-root');
      const completedPart = stubTextPart({
        id: 'part-completed',
        sessionID: 'ses-root',
        messageID: completed.info.id,
        text: 'done',
      });
      const streamingPart = stubTextPart({
        id: 'part-streaming',
        sessionID: 'ses-root',
        messageID: streaming.info.id,
        text: 'hel',
      });

      latestStorage.upsertMessage(completed.info);
      latestStorage.upsertMessage(streaming.info);
      latestStorage.upsertPart(completed.info.id, completedPart);
      latestStorage.upsertPart(streaming.info.id, streamingPart);

      const staticBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);
      expect(staticBefore.map(message => message.info.id)).toEqual([completed.info.id]);
      expect(dynamicBefore.map(message => message.info.id)).toEqual([streaming.info.id]);

      latestStorage.applyPartDelta(streaming.info.id, streamingPart.id, 'text', 'lo');

      const staticAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);
      expect(staticAfter).toBe(staticBefore);
      expect(staticAfter[0]).toBe(staticBefore[0]);
      expect(dynamicAfter).not.toBe(dynamicBefore);
      expect((dynamicAfter[0]?.parts[0] as TextPart | undefined)?.text).toBe('hello');
    });

    it('keeps the static prefix stable and rebuilds only the changed streaming tail row', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const completedOne = createStoredAssistantMessage('msg-completed-1', 'ses-root', {
        time: { created: 1, completed: 2 },
      });
      const completedTwo = createStoredAssistantMessage('msg-completed-2', 'ses-root', {
        time: { created: 2, completed: 3 },
      });
      const streamingOne = createStoredAssistantMessage('msg-streaming-1', 'ses-root', {
        time: { created: 3 },
      });
      const streamingTwo = createStoredAssistantMessage('msg-streaming-2', 'ses-root', {
        time: { created: 4 },
      });
      const streamingOnePart = stubTextPart({
        id: 'part-streaming-1',
        sessionID: 'ses-root',
        messageID: streamingOne.info.id,
        text: 'first',
      });
      const streamingTwoPart = stubTextPart({
        id: 'part-streaming-2',
        sessionID: 'ses-root',
        messageID: streamingTwo.info.id,
        text: 'hel',
      });

      latestStorage.upsertMessage(completedOne.info);
      latestStorage.upsertMessage(completedTwo.info);
      latestStorage.upsertMessage(streamingOne.info);
      latestStorage.upsertMessage(streamingTwo.info);
      latestStorage.upsertPart(streamingOne.info.id, streamingOnePart);
      latestStorage.upsertPart(streamingTwo.info.id, streamingTwoPart);

      const listBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const staticBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);
      expect(staticBefore.map(message => message.info.id)).toEqual([
        completedOne.info.id,
        completedTwo.info.id,
      ]);
      expect(dynamicBefore.map(message => message.info.id)).toEqual([
        streamingOne.info.id,
        streamingTwo.info.id,
      ]);

      latestStorage.applyPartDelta(streamingTwo.info.id, streamingTwoPart.id, 'text', 'lo');

      const listAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const staticAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);

      expect(listAfter).not.toBe(listBefore);
      expect(listAfter[0]).toBe(listBefore[0]);
      expect(listAfter[1]).toBe(listBefore[1]);
      expect(staticAfter).toBe(staticBefore);
      expect(staticAfter[0]).toBe(staticBefore[0]);
      expect(staticAfter[1]).toBe(staticBefore[1]);
      expect(dynamicAfter).not.toBe(dynamicBefore);
      expect(dynamicAfter[0]).toBe(dynamicBefore[0]);
      expect(dynamicAfter[1]).not.toBe(dynamicBefore[1]);
      expect((dynamicAfter[1]?.parts[0] as TextPart | undefined)?.text).toBe('hello');
    });

    it('updates the static boundary when an earlier completed row starts streaming and later completes', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const completedOne = createStoredAssistantMessage('msg-completed-1', 'ses-root', {
        time: { created: 1, completed: 2 },
      });
      const completedTwo = createStoredAssistantMessage('msg-completed-2', 'ses-root', {
        time: { created: 2, completed: 3 },
      });
      const streaming = createStoredAssistantMessage('msg-streaming', 'ses-root', {
        time: { created: 3 },
      });

      latestStorage.upsertMessage(completedOne.info);
      latestStorage.upsertMessage(completedTwo.info);
      latestStorage.upsertMessage(streaming.info);

      const staticBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);
      expect(staticBefore.map(message => message.info.id)).toEqual([
        completedOne.info.id,
        completedTwo.info.id,
      ]);
      expect(dynamicBefore.map(message => message.info.id)).toEqual([streaming.info.id]);

      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-completed-2', 'ses-root', {
          time: { created: 2 },
        }).info
      );

      const staticDuring = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicDuring = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);
      expect(staticDuring.map(message => message.info.id)).toEqual([completedOne.info.id]);
      expect(staticDuring[0]).toBe(staticBefore[0]);
      expect(dynamicDuring.map(message => message.info.id)).toEqual([
        completedTwo.info.id,
        streaming.info.id,
      ]);

      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-completed-2', 'ses-root', {
          time: { created: 2, completed: 4 },
        }).info
      );

      const staticAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);
      expect(staticAfter.map(message => message.info.id)).toEqual([
        completedOne.info.id,
        completedTwo.info.id,
      ]);
      expect(dynamicAfter.map(message => message.info.id)).toEqual([streaming.info.id]);
    });

    it('keeps root message arrays stable across a child-only delta', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const root = createStoredAssistantMessage('msg-root', 'ses-root');
      const rootPart = stubTextPart({
        id: 'part-root',
        sessionID: 'ses-root',
        messageID: root.info.id,
        text: 'root text',
      });
      const child = createStoredMessage('msg-child', 'child-1', 'assistant');
      const childPart = stubTextPart({
        id: 'part-child',
        sessionID: 'child-1',
        messageID: child.info.id,
        text: 'hel',
      });

      latestStorage.upsertMessage(root.info);
      latestStorage.upsertPart(root.info.id, rootPart);
      latestStorage.upsertMessage(child.info);
      latestStorage.upsertPart(child.info.id, childPart);

      const listBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const staticBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);

      latestStorage.applyPartDelta(child.info.id, childPart.id, 'text', 'lo');

      expect(atomValue(config.store, mgr.atoms.messagesList)).toBe(listBefore);
      expect(atomValue(config.store, mgr.atoms.staticMessages)).toBe(staticBefore);
      expect(atomValue(config.store, mgr.atoms.dynamicMessages)).toBe(dynamicBefore);
    });

    it('moves a completed streaming row from the dynamic tail to the static prefix', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      const streaming = createStoredAssistantMessage('msg-streaming', 'ses-root');
      latestStorage.upsertMessage(streaming.info);

      const staticBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicBefore = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);
      expect(staticBefore).toEqual([]);
      expect(dynamicBefore.map(message => message.info.id)).toEqual([streaming.info.id]);

      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-streaming', 'ses-root', {
          time: { created: 1, completed: 2 },
        }).info
      );

      const staticAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.staticMessages);
      const dynamicAfter = atomValue<StoredMessage[]>(config.store, mgr.atoms.dynamicMessages);
      expect(staticAfter).not.toBe(staticBefore);
      expect(staticAfter.map(message => message.info.id)).toEqual([streaming.info.id]);
      expect(dynamicAfter).not.toBe(dynamicBefore);
      expect(dynamicAfter).toEqual([]);
    });

    it('returns no rows for the previous root id after switching away from a root-only session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(createStoredAssistantMessage('msg-root', 'ses-root').info);
      const before = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(before('ses-root')).toEqual([]);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-next' });
      });
      await mgr.switchSession(kiloId('ses-next'));

      const after = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(after).not.toBe(before);
      expect(after('ses-root')).toEqual([]);
    });

    it('drops cleared child rows and never surfaces a cleared root row through the reused getter', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      mockSession.connect.mockImplementation(() => {
        mockSessionCallbacks.onSessionCreated?.({ id: 'ses-root' });
      });

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      const child = createStoredMessage('msg-child', 'child-1', 'assistant');
      latestStorage.upsertMessage(createStoredAssistantMessage('msg-root', 'ses-root').info);
      latestStorage.upsertMessage(child.info);

      const before = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(before('child-1').map(message => message.info.id)).toEqual(['msg-child']);
      expect(before('ses-root')).toEqual([]);

      latestStorage.clear();

      const after = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(after).not.toBe(before);
      expect(after('child-1')).toEqual([]);
      expect(after('ses-root')).toEqual([]);
    });
  });

  describe('context usage', () => {
    it('exposes token footprint and runtime model identity from the root assistant response', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(createStoredAssistantMessage('msg-001', 'ses-root').info);

      expect(atomValue(config.store, mgr.atoms.contextUsage)).toEqual({
        contextTokens: 20,
        providerID: 'kilo',
        modelID: 'anthropic/claude-sonnet-4',
      });
    });

    it('never falls back to the pre-compaction reading after /compact', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      // The 96%-full turn the session reported before `/compact`.
      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-001', 'ses-root', {
          tokens: { input: 190_000, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } },
        }).info
      );
      expect(atomValue(config.store, mgr.atoms.contextUsage)).toEqual({
        contextTokens: 191_000,
        providerID: 'kilo',
        modelID: 'anthropic/claude-sonnet-4',
      });

      // `/compact` completes: the summary carries no usable reading of its own,
      // and the pre-compaction figure must not come back through it.
      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-002', 'ses-root', {
          mode: 'compaction',
          agent: 'compaction',
          summary: true,
          finish: 'stop',
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }).info
      );
      expect(atomValue(config.store, mgr.atoms.contextUsage)).toBeUndefined();

      // The first turn on the compacted context reports the new figure.
      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-003', 'ses-root', {
          tokens: { input: 27_000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
        }).info
      );
      expect(atomValue(config.store, mgr.atoms.contextUsage)).toEqual({
        contextTokens: 27_500,
        providerID: 'kilo',
        modelID: 'anthropic/claude-sonnet-4',
      });
    });

    it('replaces the metric with the latest eligible root assistant response', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(createStoredAssistantMessage('msg-001', 'ses-root').info);
      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-002', 'ses-root', {
          modelID: 'openai/gpt-5',
          tokens: { input: 20, output: 5, reasoning: 1, cache: { read: 2, write: 3 } },
        }).info
      );

      expect(atomValue(config.store, mgr.atoms.contextUsage)).toEqual({
        contextTokens: 31,
        providerID: 'kilo',
        modelID: 'openai/gpt-5',
      });
    });

    it('keeps the previous metric while the latest root assistant response has zero output', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(createStoredAssistantMessage('msg-001', 'ses-root').info);
      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-002', 'ses-root', {
          modelID: 'openai/gpt-5',
          tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }).info
      );

      expect(atomValue(config.store, mgr.atoms.contextUsage)).toEqual({
        contextTokens: 20,
        providerID: 'kilo',
        modelID: 'anthropic/claude-sonnet-4',
      });
    });

    it('ignores later child-session assistant responses', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(createStoredAssistantMessage('msg-001', 'ses-root').info);
      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-002', 'ses-child', {
          modelID: 'openai/gpt-5',
          tokens: { input: 200, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        }).info
      );

      expect(atomValue(config.store, mgr.atoms.contextUsage)).toEqual({
        contextTokens: 20,
        providerID: 'kilo',
        modelID: 'anthropic/claude-sonnet-4',
      });
    });

    it('clears and replaces the metric when switching sessions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(createStoredAssistantMessage('msg-001', 'ses-root').info);
      expect(atomValue(config.store, mgr.atoms.contextUsage)).toEqual({
        contextTokens: 20,
        providerID: 'kilo',
        modelID: 'anthropic/claude-sonnet-4',
      });

      await mgr.switchSession(kiloId('ses-next'));
      if (!latestStorage) throw new Error('expected session storage');
      expect(atomValue(config.store, mgr.atoms.contextUsage)).toBeUndefined();

      latestStorage.upsertMessage(
        createStoredAssistantMessage('msg-002', 'ses-next', {
          modelID: 'openai/gpt-5',
          tokens: { input: 40, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        }).info
      );
      expect(atomValue(config.store, mgr.atoms.contextUsage)).toEqual({
        contextTokens: 50,
        providerID: 'kilo',
        modelID: 'openai/gpt-5',
      });
    });
  });

  describe('causal transcript ordering', () => {
    it('repairs reply-before-parent replay and canonical updates without changing stored IDs', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      const storage = latestStorage;
      const reply = createStoredAssistantMessage('a-reply', 'ses-root', {
        parentID: 'z-prompt',
        time: { created: 1 },
      });
      storage.upsertMessage(reply.info);
      expect(config.store.get(mgr.atoms.messagesList).map(row => row.info.id)).toEqual(['a-reply']);

      const optimistic = {
        ...stubUserMessage({ id: 'z-prompt', sessionID: 'ses-root', time: { created: 60_000 } }),
        synthetic: true,
      };
      storage.upsertMessage(optimistic);
      storage.upsertMessage(
        createStoredAssistantMessage('b-continuation', 'ses-root', {
          parentID: 'z-prompt',
        }).info
      );
      expect(storage.getMessageIds()).toEqual(['a-reply', 'b-continuation', 'z-prompt']);
      expect(config.store.get(mgr.atoms.messagesList).map(row => row.info.id)).toEqual([
        'z-prompt',
        'a-reply',
        'b-continuation',
      ]);
      storage.upsertMessage(stubUserMessage({ id: 'z-prompt', sessionID: 'ses-root' }));
      expect(config.store.get(mgr.atoms.messagesList)[0]?.info).not.toHaveProperty('synthetic');
      expect(config.store.get(mgr.atoms.messagesList).map(row => row.info.id)).toEqual([
        'z-prompt',
        'a-reply',
        'b-continuation',
      ]);
      storage.deleteMessage('z-prompt');
      expect(config.store.get(mgr.atoms.messagesList).map(row => row.info.id)).toEqual([
        'a-reply',
        'b-continuation',
      ]);
      mgr.destroy();
    });

    it('orders each child transcript independently and keeps message IDs stable during token deltas', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      const storage = latestStorage;
      storage.upsertMessage(
        createStoredAssistantMessage('a-child-reply', 'ses-child', {
          parentID: 'z-child-prompt',
        }).info
      );
      storage.upsertMessage(stubUserMessage({ id: 'z-child-prompt', sessionID: 'ses-child' }));
      storage.upsertMessage(
        createStoredAssistantMessage('b-root-reply', 'ses-root', {
          parentID: 'z-child-prompt',
        }).info
      );
      const getChildren = config.store.get(mgr.atoms.childMessages);
      expect(getChildren('ses-child').map(row => row.info.id)).toEqual([
        'z-child-prompt',
        'a-child-reply',
      ]);
      expect(config.store.get(mgr.atoms.messagesList).map(row => row.info.id)).toEqual([
        'b-root-reply',
      ]);
      const storedIds = config.store.get(storage.atoms.messageIds);
      storage.upsertPart(
        'a-child-reply',
        stubTextPart({
          id: 'part-child',
          sessionID: 'ses-child',
          messageID: 'a-child-reply',
          text: 'First',
        })
      );
      storage.applyPartDelta('a-child-reply', 'part-child', 'text', ' continuation');
      expect(config.store.get(storage.atoms.messageIds)).toBe(storedIds);
      expect(
        config.store
          .get(mgr.atoms.childMessages)('ses-child')
          .map(row => row.info.id)
      ).toEqual(['z-child-prompt', 'a-child-reply']);
      mgr.destroy();
    });
    it('keeps the skewed prompt static and its streaming answer in the dynamic tail', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(
        createStoredAssistantMessage('a-reply', 'ses-root', { parentID: 'z-prompt' }).info
      );
      latestStorage.upsertMessage(stubUserMessage({ id: 'z-prompt', sessionID: 'ses-root' }));
      expect(config.store.get(mgr.atoms.staticMessages).map(row => row.info.id)).toEqual([
        'z-prompt',
      ]);
      expect(config.store.get(mgr.atoms.dynamicMessages).map(row => row.info.id)).toEqual([
        'a-reply',
      ]);
      mgr.destroy();
    });
  });

  describe('child session hydration', () => {
    it('hydrates child snapshots while preserving root transcript filtering', async () => {
      const rootMessage = createStoredMessage('msg-root', 'ses-root', 'assistant');
      const childMessage = createStoredMessage('msg-child-history', 'child-1', 'assistant');
      const childPart = stubTextPart({
        id: 'part-child-history',
        sessionID: 'child-1',
        messageID: childMessage.info.id,
        text: 'Historical child message',
      });
      const config = createMockConfig({
        fetchSnapshot: jest
          .fn()
          .mockResolvedValue(
            makeSnapshot({ id: 'child-1', parentID: 'ses-root' }, [
              { info: childMessage.info, parts: [childPart] },
            ])
          ),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(rootMessage.info);

      await mgr.hydrateChildSession(kiloId('child-1'));

      expect(config.fetchSnapshot).toHaveBeenCalledWith(kiloId('child-1'));
      const childMessages = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(childMessages('child-1')).toEqual([{ info: childMessage.info, parts: [childPart] }]);
      expect(atomValue(config.store, mgr.atoms.messagesList)).toEqual([rootMessage]);
      const childHydrationState = atomValue<(childSessionId: string) => { status: string }>(
        config.store,
        mgr.atoms.childSessionHydrationState
      );
      expect(childHydrationState('child-1')).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: null,
        omittedItemCount: 0,
      });
    });

    it('merges fetched history into live child messages without duplicating them', async () => {
      const childMessage = createStoredMessage('msg-child-live', 'child-live', 'assistant');
      const livePart = stubTextPart({
        id: 'part-child-live',
        sessionID: 'child-live',
        messageID: childMessage.info.id,
        text: 'Partial live text',
      });
      const historicalPart = stubTextPart({
        ...livePart,
        text: 'Complete historical text',
      });
      const config = createMockConfig({
        fetchSnapshot: jest
          .fn()
          .mockResolvedValue(
            makeSnapshot({ id: 'child-live', parentID: 'ses-root' }, [
              { info: childMessage.info, parts: [historicalPart] },
            ])
          ),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(childMessage.info);
      latestStorage.upsertPart(childMessage.info.id, livePart);

      await mgr.hydrateChildSession(kiloId('child-live'));

      const childMessages = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(childMessages('child-live')).toEqual([
        { info: childMessage.info, parts: [historicalPart] },
      ]);
    });

    it('deduplicates concurrent child snapshot hydration requests', async () => {
      let resolveSnapshot: ((snapshot: ReturnType<typeof makeSnapshot>) => void) | undefined;
      const childSnapshot = new Promise<ReturnType<typeof makeSnapshot>>(resolve => {
        resolveSnapshot = resolve;
      });
      const config = createMockConfig({
        fetchSnapshot: jest.fn().mockReturnValue(childSnapshot),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));

      const firstHydration = mgr.hydrateChildSession(kiloId('child-deduped'));
      const secondHydration = mgr.hydrateChildSession(kiloId('child-deduped'));

      expect(config.fetchSnapshot).toHaveBeenCalledTimes(1);
      const childHydrationState = atomValue<(childSessionId: string) => { status: string }>(
        config.store,
        mgr.atoms.childSessionHydrationState
      );
      expect(childHydrationState('child-deduped')).toEqual({ status: 'loading' });

      resolveSnapshot?.(makeSnapshot({ id: 'child-deduped', parentID: 'ses-root' }));
      await Promise.all([firstHydration, secondHydration]);

      const updatedChildHydrationState = atomValue<(childSessionId: string) => { status: string }>(
        config.store,
        mgr.atoms.childSessionHydrationState
      );
      expect(updatedChildHydrationState('child-deduped')).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: null,
        omittedItemCount: 0,
      });
    });

    it('ignores stale child snapshots after the active root session changes', async () => {
      let resolveSnapshot: ((snapshot: ReturnType<typeof makeSnapshot>) => void) | undefined;
      const childSnapshot = new Promise<ReturnType<typeof makeSnapshot>>(resolve => {
        resolveSnapshot = resolve;
      });
      const staleMessage = createStoredMessage('msg-child-stale', 'child-stale', 'assistant');
      const config = createMockConfig({
        fetchSnapshot: jest.fn().mockReturnValue(childSnapshot),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root-a'));
      const staleHydration = mgr.hydrateChildSession(kiloId('child-stale'));

      await mgr.switchSession(kiloId('ses-root-b'));
      resolveSnapshot?.(
        makeSnapshot({ id: 'child-stale', parentID: 'ses-root-a' }, [
          { info: staleMessage.info, parts: [] },
        ])
      );
      await staleHydration;

      const childMessages = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(childMessages('child-stale')).toEqual([]);
      const childHydrationState = atomValue<(childSessionId: string) => { status: string }>(
        config.store,
        mgr.atoms.childSessionHydrationState
      );
      expect(childHydrationState('child-stale')).toEqual({ status: 'idle' });
    });

    it('hydrates child sessions through fetchSnapshotPage without a legacy fetchSnapshot callback', async () => {
      const { fetchSnapshot: _omitted, ...baseConfig } = createMockConfig();
      const childMessage = createStoredMessage('msg-child-1', 'child-paged-only', 'assistant');
      const fetchSnapshotPage = jest.fn().mockResolvedValue({
        kind: 'success' as const,
        info: { id: 'child-paged-only' },
        messages: [childMessage],
        nextCursor: null,
        omittedItemCount: 0,
      });
      const config = {
        ...baseConfig,
        fetchSnapshotPage,
      };
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-paged-only'));

      expect(fetchSnapshotPage).toHaveBeenCalledWith(kiloId('child-paged-only'), {});
      const childHydrationState = atomValue<
        (childSessionId: string) => { status: string; hasOlder?: boolean }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(childHydrationState('child-paged-only')).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: null,
        omittedItemCount: 0,
      });
      const childMessages = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(childMessages('child-paged-only')).toHaveLength(1);
    });

    it('records a child hydration error when no snapshot fetcher is configured', async () => {
      const { fetchSnapshot: _omitted, ...baseConfig } = createMockConfig();
      const config = {
        ...baseConfig,
        fetchSnapshotPage: undefined,
      } as unknown as CreateSessionManagerConfig;
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await expect(
        mgr.hydrateChildSession(kiloId('child-missing-fetcher'))
      ).resolves.toBeUndefined();

      const childHydrationState = atomValue<
        (childSessionId: string) => { status: string; kind?: unknown; message?: string }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(childHydrationState('child-missing-fetcher')).toEqual({
        status: 'error',
        kind: null,
        message: 'Session snapshot fetching is not configured',
      });
    });

    it('allows retrying child history hydration after a snapshot fetch fails', async () => {
      const config = createMockConfig({
        fetchSnapshot: jest
          .fn()
          .mockRejectedValueOnce(new Error('fetch failed'))
          .mockResolvedValueOnce(makeSnapshot({ id: 'child-retry', parentID: 'ses-root' })),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-retry'));

      const childHydrationState = atomValue<
        (childSessionId: string) => { status: string; message?: string }
      >(config.store, mgr.atoms.childSessionHydrationState);
      // A thrown read carries no typed history kind: the state names no kind.
      expect(childHydrationState('child-retry')).toEqual({
        status: 'error',
        kind: null,
        message: 'Connection lost. Please retry in a moment.',
      });

      await mgr.hydrateChildSession(kiloId('child-retry'));

      expect(config.fetchSnapshot).toHaveBeenCalledTimes(2);
      const retriedChildHydrationState = atomValue<
        (childSessionId: string) => { status: string; message?: string }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(retriedChildHydrationState('child-retry')).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: null,
        omittedItemCount: 0,
      });
    });

    it('prefers fetchSnapshotPage over fetchSnapshot and stores the child cursor', async () => {
      const childMessage = createStoredMessage('msg-child-page', 'child-page', 'assistant');
      const childPart = stubTextPart({
        id: 'part-child-page',
        sessionID: 'child-page',
        messageID: childMessage.info.id,
        text: 'Paged child message',
      });
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({
          kiloSessionId: 'child-page',
          messages: [{ info: childMessage.info, parts: [childPart] }],
          nextCursor: 'cursor-A',
        })
      );
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      await mgr.hydrateChildSession(kiloId('child-page'));

      expect(fetchSnapshotPage).toHaveBeenCalledWith(kiloId('child-page'), {});
      expect(config.fetchSnapshot).not.toHaveBeenCalled();
      const childMessages = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(childMessages('child-page')).toEqual([
        { info: childMessage.info, parts: [childPart] },
      ]);
      const state = atomValue<
        (childSessionId: string) => {
          status: string;
          cursor?: string | null;
          hasOlder?: boolean;
          isLoadingOlder?: boolean;
          olderError?: unknown;
        }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(state('child-page')).toEqual({
        status: 'ready',
        cursor: 'cursor-A',
        hasOlder: true,
        isLoadingOlder: false,
        olderError: null,
        omittedItemCount: 0,
      });
    });

    it('sets the error state when the first child page is null', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () => null);
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-null'));

      const state = atomValue<(childSessionId: string) => { status: string; message?: string }>(
        config.store,
        mgr.atoms.childSessionHydrationState
      );
      expect(state('child-null')).toEqual({
        status: 'error',
        kind: null,
        message: 'This session is no longer available.',
      });
    });

    it('sets the error state when the first child page is a typed failure', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () => ({
        kind: 'retryable_failure' as const,
      }));
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-fail'));

      const state = atomValue<(childSessionId: string) => { status: string; message?: string }>(
        config.store,
        mgr.atoms.childSessionHydrationState
      );
      // The machine kind decides the Retry, and the canonical history copy
      // replaces the generic one for the same read.
      expect(state('child-fail')).toEqual({
        status: 'error',
        kind: 'retryable_failure',
        message: 'Session history temporarily unavailable',
      });
    });

    it.each(['invalid_data', 'too_large'] as const)(
      'names a terminal %s first child page as unavailable history',
      async kind => {
        const fetchSnapshotPage = createPageFetchMock(async () => ({ kind }));
        const config = createMockConfig({ fetchSnapshotPage });
        const mgr = createSessionManager(config);

        await mgr.switchSession(kiloId('ses-root'));
        await mgr.hydrateChildSession(kiloId(`child-${kind}`));

        const state = atomValue<(childSessionId: string) => { status: string; message?: string }>(
          config.store,
          mgr.atoms.childSessionHydrationState
        );
        expect(state(`child-${kind}`)).toEqual({
          status: 'error',
          kind,
          message: sessionSnapshotFailureMessage(kind).message,
        });
      }
    );

    it('clears a stored first-page hydration error when a live child chat event arrives', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () => ({
        kind: 'retryable_failure' as const,
      }));
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-streams'));

      const readState = () =>
        atomValue<(childSessionId: string) => { status: string }>(
          config.store,
          mgr.atoms.childSessionHydrationState
        );
      expect(readState()('child-streams')).toEqual(expect.objectContaining({ status: 'error' }));

      // A live child message reaches the manager as a chat event carrying the
      // child's session id. The session's chat processor writes the row into
      // storage before the manager sees the event, so the event is proof the
      // child has rows and the load failure is stale.
      const liveMessage = createStoredMessage('msg-child-streams', 'child-streams', 'assistant');
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(liveMessage.info);
      mockSessionCallbacks.onEvent?.({ type: 'message.updated', info: liveMessage.info });

      expect(readState()('child-streams')).toEqual({ status: 'idle' });
    });

    it('keeps a stored first-page hydration error while no child chat event arrives', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () => ({
        kind: 'retryable_failure' as const,
      }));
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-silent'));

      // An event for a different child must not clear this child's error.
      const otherMessage = createStoredMessage('msg-child-other', 'child-other', 'assistant');
      mockSessionCallbacks.onEvent?.({ type: 'message.updated', info: otherMessage.info });

      const state = atomValue<(childSessionId: string) => { status: string }>(
        config.store,
        mgr.atoms.childSessionHydrationState
      );
      expect(state('child-silent')).toEqual(expect.objectContaining({ status: 'error' }));
    });

    it('keeps a stored first-page hydration error when only a part for the child arrives', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () => ({
        kind: 'retryable_failure' as const,
      }));
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-part-only'));

      const readState = () =>
        atomValue<(childSessionId: string) => { status: string }>(
          config.store,
          mgr.atoms.childSessionHydrationState
        );
      expect(readState()('child-part-only')).toEqual(expect.objectContaining({ status: 'error' }));

      // A part without its `message.updated` info writes no message row —
      // `getChildMessages` only sees ids with stored info. Dropping the stored
      // failure here would leave the sheet with no rows, no error, and no retry
      // path, so the clear requires the same row proof the failure store does.
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertPart(
        'msg-child-part-only',
        stubTextPart({
          id: 'part-child-part-only',
          sessionID: 'child-part-only',
          messageID: 'msg-child-part-only',
          text: 'streaming',
        })
      );
      mockSessionCallbacks.onEvent?.({
        type: 'message.part.delta',
        sessionId: 'child-part-only',
        messageId: 'msg-child-part-only',
        partId: 'part-child-part-only',
        field: 'text',
        delta: 'streaming',
      });

      expect(readState()('child-part-only')).toEqual(expect.objectContaining({ status: 'error' }));
    });

    it('does not store a first-page hydration error once the child already streamed rows', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () => ({
        kind: 'retryable_failure' as const,
      }));
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');

      // A live child chat event already arrived: its row landed in storage
      // before the first-page fetch settles.
      const liveMessage = createStoredMessage('msg-child-live', 'child-live', 'assistant');
      latestStorage.upsertMessage(liveMessage.info);
      mockSessionCallbacks.onEvent?.({ type: 'message.updated', info: liveMessage.info });

      await mgr.hydrateChildSession(kiloId('child-live'));

      const state = atomValue<(childSessionId: string) => { status: string; message?: string }>(
        config.store,
        mgr.atoms.childSessionHydrationState
      );
      // The streamed rows are the truth: the failure must not become a stored
      // "could not load" error that reappears once the child stops streaming.
      expect(state('child-live')).not.toEqual(expect.objectContaining({ status: 'error' }));
    });

    it('loadOlderChildMessages pages by the child cursor and updates only per-child state', async () => {
      const firstMessage = createStoredMessage('msg-child-old-1', 'child-old', 'assistant');
      const secondMessage = createStoredMessage('msg-child-old-2', 'child-old', 'assistant');
      const firstPart = stubTextPart({
        id: 'part-child-old-1',
        sessionID: 'child-old',
        messageID: firstMessage.info.id,
        text: 'First page',
      });
      const secondPart = stubTextPart({
        id: 'part-child-old-2',
        sessionID: 'child-old',
        messageID: secondMessage.info.id,
        text: 'Second page',
      });
      const fetchSnapshotPage = createPageFetchMock(async (_id, options) => {
        if (!options.cursor) {
          return makePage({
            kiloSessionId: 'child-old',
            messages: [{ info: firstMessage.info, parts: [firstPart] }],
            nextCursor: 'cursor-A',
          });
        }
        return makePage({
          kiloSessionId: 'child-old',
          messages: [{ info: secondMessage.info, parts: [secondPart] }],
          nextCursor: null,
        });
      });
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      if (!latestStorage) throw new Error('expected session storage');
      await mgr.hydrateChildSession(kiloId('child-old'));

      await mgr.loadOlderChildMessages(kiloId('child-old'));

      expect(fetchSnapshotPage).toHaveBeenCalledWith(kiloId('child-old'), {
        cursor: 'cursor-A',
      });
      const childMessages = atomValue<(childSessionId: string) => StoredMessage[]>(
        config.store,
        mgr.atoms.childMessages
      );
      expect(childMessages('child-old')).toEqual([
        { info: firstMessage.info, parts: [firstPart] },
        { info: secondMessage.info, parts: [secondPart] },
      ]);
      // Both child pages seed the live part positions.
      expect(mockSession.observeProjected.mock.calls).toEqual([
        [[{ info: firstMessage.info, parts: [firstPart] }]],
        [[{ info: secondMessage.info, parts: [secondPart] }]],
      ]);
      const state = atomValue<
        (childSessionId: string) => {
          status: string;
          cursor?: string | null;
          hasOlder?: boolean;
          isLoadingOlder?: boolean;
          olderError?: unknown;
        }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(state('child-old')).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: null,
        omittedItemCount: 0,
      });
      // Root pagination state is untouched by the child load.
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
    });

    it('loadOlderChildMessages is a no-op for a non-ready child', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({ kiloSessionId: 'child-x' })
      );
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      fetchSnapshotPage.mockClear();

      await mgr.loadOlderChildMessages(kiloId('child-x'));

      expect(fetchSnapshotPage).not.toHaveBeenCalled();
    });

    it('loadOlderChildMessages keeps status ready and surfaces a retryable older error', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id === 'ses-root') return makePage({ kiloSessionId: id, nextCursor: null });
        if (!options.cursor) return makePage({ kiloSessionId: id, nextCursor: 'cursor-A' });
        return { kind: 'retryable_failure' as const };
      });

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-retryable'));
      await mgr.loadOlderChildMessages(kiloId('child-retryable'));

      const state = atomValue<
        (childSessionId: string) => {
          status: string;
          cursor?: string | null;
          hasOlder?: boolean;
          isLoadingOlder?: boolean;
          olderError?: unknown;
          omittedItemCount?: number;
        }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(state('child-retryable')).toEqual({
        status: 'ready',
        cursor: 'cursor-A',
        hasOlder: true,
        isLoadingOlder: false,
        olderError: { kind: 'retryable' },
        omittedItemCount: 0,
      });
      // Root pagination atoms are untouched by the child's later-page failure.
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toBeNull();

      // Retryable: the cursor survives, so a retry re-fetches the same page.
      await mgr.loadOlderChildMessages(kiloId('child-retryable'));
      const childCalls = fetchSnapshotPage.mock.calls.filter(([id]) => id === 'child-retryable');
      expect(childCalls[childCalls.length - 1]).toEqual([
        kiloId('child-retryable'),
        { cursor: 'cursor-A' },
      ]);
    });

    it('loadOlderChildMessages maps a thrown later-page fetch to a retryable older error', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id === 'ses-root') return makePage({ kiloSessionId: id, nextCursor: null });
        if (!options.cursor) return makePage({ kiloSessionId: id, nextCursor: 'cursor-A' });
        throw new Error('fetch failed');
      });

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-throw'));
      await mgr.loadOlderChildMessages(kiloId('child-throw'));

      const state = atomValue<
        (childSessionId: string) => {
          status: string;
          cursor?: string | null;
          hasOlder?: boolean;
          isLoadingOlder?: boolean;
          olderError?: unknown;
          omittedItemCount?: number;
        }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(state('child-throw')).toEqual({
        status: 'ready',
        cursor: 'cursor-A',
        hasOlder: true,
        isLoadingOlder: false,
        olderError: { kind: 'retryable' },
        omittedItemCount: 0,
      });
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toBeNull();
    });

    it('loadOlderChildMessages clears isLoadingOlder and reports a retryable error when the child page replay throws', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
          if (id === 'ses-root') return makePage({ kiloSessionId: id, nextCursor: null });
          if (!options.cursor) return makePage({ kiloSessionId: id, nextCursor: 'cursor-A' });
          return {
            ...makePage({ kiloSessionId: id, nextCursor: null }),
            messages: new Proxy([], {
              get(target, property, receiver) {
                if (property === Symbol.iterator || property === 'map') {
                  throw new Error('poisoned child page');
                }
                return Reflect.get(target, property, receiver);
              },
            }) as unknown as SessionSnapshotPage['messages'],
          };
        });

        const config = createMockConfig({ fetchSnapshotPage });
        const mgr = createSessionManager(config);

        await mgr.switchSession(kiloId('ses-root'));
        await mgr.hydrateChildSession(kiloId('child-poisoned'));
        await mgr.loadOlderChildMessages(kiloId('child-poisoned'));

        const state = atomValue<
          (childSessionId: string) => {
            status: string;
            cursor?: string | null;
            hasOlder?: boolean;
            isLoadingOlder?: boolean;
            olderError?: unknown;
          }
        >(config.store, mgr.atoms.childSessionHydrationState);
        expect(state('child-poisoned')).toEqual({
          status: 'ready',
          cursor: 'cursor-A',
          hasOlder: true,
          isLoadingOlder: false,
          olderError: { kind: 'retryable' },
          omittedItemCount: 0,
        });
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('Failed to apply an older child page'),
          expect.any(Error)
        );

        // Retryable: the cursor survives, so a retry re-fetches the same page.
        await mgr.loadOlderChildMessages(kiloId('child-poisoned'));
        const childCalls = fetchSnapshotPage.mock.calls.filter(([id]) => id === 'child-poisoned');
        expect(childCalls[childCalls.length - 1]).toEqual([
          kiloId('child-poisoned'),
          { cursor: 'cursor-A' },
        ]);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('loadOlderChildMessages surfaces invalid_data as a non-retryable older error', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id === 'ses-root') return makePage({ kiloSessionId: id, nextCursor: null });
        if (!options.cursor) return makePage({ kiloSessionId: id, nextCursor: 'cursor-A' });
        return { kind: 'invalid_data' as const };
      });

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-invalid'));
      await mgr.loadOlderChildMessages(kiloId('child-invalid'));

      const state = atomValue<
        (childSessionId: string) => {
          status: string;
          cursor?: string | null;
          hasOlder?: boolean;
          isLoadingOlder?: boolean;
          olderError?: unknown;
          omittedItemCount?: number;
        }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(state('child-invalid')).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: { kind: 'invalid_data' },
        omittedItemCount: 0,
      });
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toBeNull();

      // Terminal: the child must not issue another page fetch.
      const fetchesBefore = fetchSnapshotPage.mock.calls.filter(
        ([id]) => id === 'child-invalid'
      ).length;
      await mgr.loadOlderChildMessages(kiloId('child-invalid'));
      expect(fetchSnapshotPage.mock.calls.filter(([id]) => id === 'child-invalid').length).toBe(
        fetchesBefore
      );
    });

    it('loadOlderChildMessages surfaces too_large as a non-retryable older error', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id === 'ses-root') return makePage({ kiloSessionId: id, nextCursor: null });
        if (!options.cursor) return makePage({ kiloSessionId: id, nextCursor: 'cursor-A' });
        return { kind: 'too_large' as const };
      });

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-large'));
      await mgr.loadOlderChildMessages(kiloId('child-large'));

      const state = atomValue<
        (childSessionId: string) => {
          status: string;
          cursor?: string | null;
          hasOlder?: boolean;
          isLoadingOlder?: boolean;
          olderError?: unknown;
          omittedItemCount?: number;
        }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(state('child-large')).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: { kind: 'too_large' },
        omittedItemCount: 0,
      });
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toBeNull();

      // Terminal: the child must not issue another page fetch.
      const fetchesBefore = fetchSnapshotPage.mock.calls.filter(
        ([id]) => id === 'child-large'
      ).length;
      await mgr.loadOlderChildMessages(kiloId('child-large'));
      expect(fetchSnapshotPage.mock.calls.filter(([id]) => id === 'child-large').length).toBe(
        fetchesBefore
      );
    });

    it('loadOlderChildMessages treats a worker-404 later page as terminal', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id === 'ses-root') return makePage({ kiloSessionId: id, nextCursor: null });
        if (!options.cursor) return makePage({ kiloSessionId: id, nextCursor: 'cursor-A' });
        return null;
      });

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-gone'));
      await mgr.loadOlderChildMessages(kiloId('child-gone'));

      const state = atomValue<
        (childSessionId: string) => {
          status: string;
          cursor?: string | null;
          hasOlder?: boolean;
          isLoadingOlder?: boolean;
          olderError?: unknown;
          omittedItemCount?: number;
        }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(state('child-gone')).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: { kind: 'invalid_data' },
        omittedItemCount: 0,
      });

      const fetchesBefore = fetchSnapshotPage.mock.calls.filter(
        ([id]) => id === 'child-gone'
      ).length;
      await mgr.loadOlderChildMessages(kiloId('child-gone'));
      expect(fetchSnapshotPage.mock.calls.filter(([id]) => id === 'child-gone').length).toBe(
        fetchesBefore
      );
    });

    it('re-arms child paging after the root session is switched', async () => {
      let olderOutcome: 'terminal' | 'success' = 'terminal';
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id === 'ses-root') return makePage({ kiloSessionId: id, nextCursor: null });
        if (!options.cursor) return makePage({ kiloSessionId: id, nextCursor: 'cursor-A' });
        return olderOutcome === 'terminal'
          ? { kind: 'invalid_data' as const }
          : makePage({ kiloSessionId: id, nextCursor: null });
      });

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-rearm'));
      await mgr.loadOlderChildMessages(kiloId('child-rearm'));

      // Reopening the child does not clear the latch: the hydration state is
      // still ready, so the manager does not refetch the page it gave up on.
      await mgr.hydrateChildSession(kiloId('child-rearm'));
      await mgr.loadOlderChildMessages(kiloId('child-rearm'));
      expect(
        fetchSnapshotPage.mock.calls.filter(([, options]) => options.cursor === 'cursor-A')
      ).toHaveLength(1);

      // The next root switch resets the per-child state, which re-arms paging.
      await mgr.switchSession(kiloId('ses-root'));
      olderOutcome = 'success';
      await mgr.hydrateChildSession(kiloId('child-rearm'));
      await mgr.loadOlderChildMessages(kiloId('child-rearm'));
      expect(
        fetchSnapshotPage.mock.calls.filter(([, options]) => options.cursor === 'cursor-A')
      ).toHaveLength(2);
    });

    it('loadOlderChildMessages accumulates omittedItemCount across pages', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id === 'ses-root') return makePage({ kiloSessionId: id, nextCursor: null });
        if (!options.cursor)
          return makePage({ kiloSessionId: id, nextCursor: 'cursor-A', omittedItemCount: 2 });
        return makePage({ kiloSessionId: id, nextCursor: null, omittedItemCount: 3 });
      });

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-omit'));
      await mgr.loadOlderChildMessages(kiloId('child-omit'));

      const state = atomValue<
        (childSessionId: string) => { status: string; omittedItemCount?: number }
      >(config.store, mgr.atoms.childSessionHydrationState);
      expect(state('child-omit')).toEqual(
        expect.objectContaining({ status: 'ready', omittedItemCount: 5 })
      );
    });
  });

  describe('child session errors', () => {
    it('routes child session errors to the per-child atom without touching root atoms', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));

      mockSessionCallbacks.onChildSessionError?.(
        'child-1',
        'Requests ending with a model turn are not supported.'
      );

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.statusIndicator)).toBeNull();
      const childSessionError = atomValue<(childSessionId: string) => string | null>(
        config.store,
        mgr.atoms.childSessionError
      );
      expect(childSessionError('child-1')).toBe(
        'Requests ending with a model turn are not supported.'
      );
      expect(childSessionError('other-child')).toBeNull();
    });

    it('clears child session errors when switching sessions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));

      mockSessionCallbacks.onChildSessionError?.(
        'child-1',
        'Requests ending with a model turn are not supported.'
      );

      expect(
        atomValue<(childSessionId: string) => string | null>(
          config.store,
          mgr.atoms.childSessionError
        )('child-1')
      ).toBe('Requests ending with a model turn are not supported.');

      await mgr.switchSession(kiloId('ses-other'));

      const childSessionError = atomValue<(childSessionId: string) => string | null>(
        config.store,
        mgr.atoms.childSessionError
      );
      expect(childSessionError('child-1')).toBeNull();
    });
  });

  describe('sessionConfig variant tracking', () => {
    it('updates variant from assistant message events', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const mockedCreate = jest.mocked(createCloudAgentSession);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = mockedCreate.mock.calls[0][0];

      sessionConfig.onEvent?.({
        type: 'message.updated',
        info: {
          id: 'msg-1',
          sessionID: 'ses-1',
          role: 'assistant',
          modelID: 'claude-3-5-sonnet',
          providerID: 'test',
          mode: 'code',
          variant: 'high',
          time: { created: 1 },
          agent: 'test',
          cost: 0,
          parentID: '',
          path: { cwd: '', root: '' },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });

      const sc = atomValue<{ variant?: string | null }>(config.store, mgr.atoms.sessionConfig);
      expect(sc?.variant).toBe('high');
    });

    it('sets variant to null when assistant message has no variant', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const mockedCreate = jest.mocked(createCloudAgentSession);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = mockedCreate.mock.calls[0][0];

      sessionConfig.onEvent?.({
        type: 'message.updated',
        info: {
          id: 'msg-1',
          sessionID: 'ses-1',
          role: 'assistant',
          modelID: 'claude-3-5-sonnet',
          providerID: 'test',
          mode: 'code',
          time: { created: 1 },
          agent: 'test',
          cost: 0,
          parentID: '',
          path: { cwd: '', root: '' },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });

      const sc = atomValue<{ variant?: string | null }>(config.store, mgr.atoms.sessionConfig);
      expect(sc?.variant).toBe(null);
    });

    it('ignores sessionConfig updates from child assistant messages', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const mockedCreate = jest.mocked(createCloudAgentSession);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = mockedCreate.mock.calls[0][0];

      sessionConfig.onEvent?.({
        type: 'message.updated',
        info: {
          id: 'msg-child-1',
          sessionID: 'child-1',
          role: 'assistant',
          modelID: 'child-model',
          providerID: 'test',
          mode: 'primary',
          variant: 'high',
          time: { created: 1 },
          agent: 'child-agent',
          cost: 0,
          parentID: '',
          path: { cwd: '', root: '' },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });

      const sc = atomValue<{ model?: string; mode?: string; variant?: string | null }>(
        config.store,
        mgr.atoms.sessionConfig
      );
      expect(sc?.model).toBe('claude-3-5-sonnet');
      expect(sc?.mode).toBe('code');
      expect(sc?.variant).toBe(null);
    });

    it('updates sessionConfig.mode from assistant agent slug, not visibility mode', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const mockedCreate = jest.mocked(createCloudAgentSession);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = mockedCreate.mock.calls[0][0];

      // Custom agents always carry `mode: 'primary' | 'subagent' | 'all'` as
      // visibility; the slug lives on `agent`. The picker must track the slug.
      sessionConfig.onEvent?.({
        type: 'message.updated',
        info: {
          id: 'msg-1',
          sessionID: 'ses-1',
          role: 'assistant',
          modelID: 'claude-3-5-sonnet',
          providerID: 'test',
          mode: 'primary',
          time: { created: 1 },
          agent: 'e-code',
          cost: 0,
          parentID: '',
          path: { cwd: '', root: '' },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });

      const sc = atomValue<{ mode?: string }>(config.store, mgr.atoms.sessionConfig);
      expect(sc?.mode).toBe('e-code');
    });

    it('keeps mode and variant after a compact/summarize assistant message', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          mode: 'plan',
          variant: 'high',
        }),
      });
      const mgr = createSessionManager(config);
      const mockedCreate = jest.mocked(createCloudAgentSession);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = mockedCreate.mock.calls[0][0];
      sessionConfig.onEvent?.({
        type: 'message.updated',
        info: {
          id: 'msg-compact',
          sessionID: 'ses-1',
          role: 'assistant',
          modelID: '',
          providerID: '',
          mode: 'primary',
          summary: true,
          time: { created: 2 },
          agent: '',
          cost: 0,
          parentID: '',
          path: { cwd: '', root: '' },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });

      const sc = atomValue<{ mode?: string; variant?: string | null }>(
        config.store,
        mgr.atoms.sessionConfig
      );
      expect(sc?.mode).toBe('plan');
      expect(sc?.variant).toBe('high');
    });

    it('keeps mode and variant when an assistant message omits agent', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          mode: 'debug',
          variant: 'max',
        }),
      });
      const mgr = createSessionManager(config);
      const mockedCreate = jest.mocked(createCloudAgentSession);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = mockedCreate.mock.calls[0][0];
      sessionConfig.onEvent?.({
        type: 'message.updated',
        info: {
          id: 'msg-stripped',
          sessionID: 'ses-1',
          role: 'assistant',
          modelID: 'claude-3-5-sonnet',
          providerID: 'test',
          mode: 'primary',
          time: { created: 2 },
          agent: '',
          cost: 0,
          parentID: '',
          path: { cwd: '', root: '' },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });

      const sc = atomValue<{ mode?: string; variant?: string | null }>(
        config.store,
        mgr.atoms.sessionConfig
      );
      expect(sc?.mode).toBe('debug');
      expect(sc?.variant).toBe('max');
    });

    it('keeps the session model over older replay while restoring the assistant mode', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          model: 'openai/gpt-5',
          mode: 'code',
          variant: null,
        }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onSessionCreated?.({
        id: 'ses-1',
        model: { providerID: 'openai', id: 'gpt-5', variant: 'high' },
      });
      const initialConfig = config.store.get(mgr.atoms.sessionConfig);
      expect(initialConfig).toEqual(
        expect.objectContaining({
          model: 'openai/gpt-5',
          mode: 'code',
          variant: null,
        })
      );

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-old', 'ses-1', {
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
          agent: 'plan',
          variant: 'max',
        }).info,
      });

      expect(config.store.get(mgr.atoms.sessionConfig)).toEqual({ ...initialConfig, mode: 'plan' });
      expect(atomValue(config.store, mgr.atoms.observedModel)).toEqual({
        model: { providerID: 'openai', modelID: 'gpt-5' },
        variant: 'high',
      });
    });

    it('keeps the cloud-agent model override selection through a late assistant config write', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({ ...defaultFetchedSession, mode: 'plan' }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onReplayComplete?.();
      const initialConfig = config.store.get(mgr.atoms.sessionConfig);
      const override = { model: 'openai/gpt-5', variant: 'high' };
      mgr.setCloudAgentModelOverride(override);

      mockSessionCallbacks.onEvent?.({
        type: 'message.updated',
        info: createStoredAssistantMessage('msg-live', 'ses-1', {
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
          agent: 'code',
          variant: 'max',
        }).info,
      });

      expect(config.store.get(mgr.atoms.sessionConfig)).toEqual({ ...initialConfig, mode: 'code' });
      expect(atomValue(config.store, mgr.atoms.cloudAgentModelOverride)).toEqual(override);
    });
  });

  describe('interrupt', () => {
    const stopRetryMessage = 'Could not stop workspace preparation. Try Stop again.';

    it('keeps the retry after one chat becomes ready and clears it only when the workspace settles', async () => {
      const notify: Array<() => void> = [];
      mockSession.state.subscribe.mockImplementation(callback => {
        notify.push(callback);
        callback();
        return () => {};
      });
      const chatA = createMockConfig();
      const managerA = createSessionManager(chatA);
      mockSession.state.getCloudStatus.mockReturnValue({ type: 'preparing' });
      await managerA.switchSession(kiloId('ses-1'));
      const receiveA = mockSessionCallbacks.onEvent;
      mockSession.interrupt.mockRejectedValueOnce(
        Object.assign(new Error(stopRetryMessage), { data: { code: 'CONFLICT' } })
      );
      await managerA.interrupt();
      expect(chatA.store.get(managerA.atoms.statusIndicator)?.message).toBe(stopRetryMessage);

      const chatB = createMockConfig();
      const managerB = createSessionManager(chatB);
      await managerB.switchSession(kiloId('ses-2'));
      expect(chatB.store.get(managerB.atoms.cloudStatus)?.type).toBe('preparing');
      mockSession.state.getCloudStatus.mockReturnValue({ type: 'ready' });
      expect(notify).toHaveLength(2);
      notify[0]?.();
      expect(chatA.store.get(managerA.atoms.cloudStatus)?.type).toBe('ready');
      expect(chatB.store.get(managerB.atoms.cloudStatus)?.type).toBe('preparing');
      expect(chatA.store.get(managerA.atoms.statusIndicator)?.message).toBe(stopRetryMessage);
      notify[1]?.();
      expect(chatB.store.get(managerB.atoms.cloudStatus)?.type).toBe('ready');
      expect(chatA.store.get(managerA.atoms.statusIndicator)?.message).toBe(stopRetryMessage);

      receiveA?.({ type: 'workspace.preparation.settled', cloudSessionId: 'agent-1' });
      expect(chatA.store.get(managerA.atoms.statusIndicator)).toBeNull();
      mockSession.send.mockResolvedValueOnce(undefined);
      await managerA.send({
        payload: { type: 'prompt', prompt: 'Continue', mode: 'code', model: 'test-model' },
      });
      expect(mockSession.send).toHaveBeenCalledTimes(1);
      expect(chatA.store.get(managerA.atoms.statusIndicator)?.message).not.toBe(stopRetryMessage);
    });

    it.each([false, true])(
      'handles local readiness before the 409 (workspace settled: %s)',
      async settled => {
        let notifyStateChange: (() => void) | undefined;
        mockSession.state.subscribe.mockImplementation(callback => {
          notifyStateChange = callback;
          callback();
          return () => {};
        });
        mockSession.state.getCloudStatus.mockReturnValue({ type: 'preparing' });
        const config = createMockConfig();
        const manager = createSessionManager(config);
        await manager.switchSession(kiloId('ses-1'));
        const response = deferred<never>();
        mockSession.interrupt.mockReturnValueOnce(response.promise);
        const interrupt = manager.interrupt();
        mockSession.state.getCloudStatus.mockReturnValue({ type: 'ready' });
        notifyStateChange?.();
        expect(config.store.get(manager.atoms.cloudStatus)?.type).toBe('ready');
        if (settled) {
          mockSessionCallbacks.onEvent?.({
            type: 'workspace.preparation.settled',
            cloudSessionId: 'agent-1',
          });
        }
        response.reject(Object.assign(new Error(stopRetryMessage), { data: { code: 'CONFLICT' } }));
        await interrupt;
        expect(config.store.get(manager.atoms.statusIndicator)?.message === stopRetryMessage).toBe(
          !settled
        );
      }
    );

    it('replaces the retry prompt with a terminal runtime error in the same cloud phase', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      const cloudStatus = { type: 'ready' } as const;
      mockSession.state.getCloudStatus.mockReturnValue(cloudStatus);
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      mockSession.interrupt.mockRejectedValueOnce(
        Object.assign(new Error(stopRetryMessage), { data: { code: 'CONFLICT' } })
      );
      await mgr.switchSession(kiloId('ses-1'));
      await mgr.interrupt();
      expect(config.store.get(mgr.atoms.statusIndicator)?.message).toBe(stopRetryMessage);
      const message = 'Agent runtime failed';
      mockSessionCallbacks.onError?.(message);
      mockSession.state.getStatus.mockReturnValue({ type: 'error', message });
      notifyStateChange?.();
      expect(config.store.get(mgr.atoms.cloudStatus)).toBe(cloudStatus);
      expect(config.store.get(mgr.atoms.statusIndicator)).toMatchObject({ type: 'error', message });
    });

    it('shows the workspace Stop retry prompt and restores Stop', async () => {
      let notifyStateChange = (): void => {
        throw new Error('Expected service state subscription');
      };
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getActivity.mockReturnValue({ type: 'busy' });
      mockSession.state.getCloudStatus.mockReturnValue({ type: 'preparing', step: 'clone' });
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const message = 'Could not stop workspace preparation. Try Stop again.';
      mockSession.interrupt.mockRejectedValueOnce(
        Object.assign(new Error(message), { data: { code: 'CONFLICT' } })
      );

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue(config.store, mgr.atoms.isStreaming)).toBe(true);
      await mgr.interrupt();

      expect(atomValue(config.store, mgr.atoms.statusIndicator)).toMatchObject({
        type: 'error',
        message,
      });
      expect(atomValue(config.store, mgr.atoms.canInterrupt)).toBe(true);
      expect(atomValue(config.store, mgr.atoms.isStreaming)).toBe(true);
      mockSession.state.getCloudStatus.mockReturnValue({
        type: 'preparing',
        step: 'setup_commands',
        message: 'Installing dependencies',
      });
      notifyStateChange();
      expect(atomValue(config.store, mgr.atoms.statusIndicator)).toMatchObject({
        type: 'error',
        message,
      });
      expect(atomValue(config.store, mgr.atoms.canInterrupt)).toBe(true);
      await mgr.interrupt();
      expect(mockSession.interrupt).toHaveBeenCalledTimes(2);
      expect(atomValue(config.store, mgr.atoms.statusIndicator)).toMatchObject({
        code: 'session-stopped',
      });
    });

    it.each([
      'workspace settled',
      'stopped',
      'disconnected',
      'interrupt unavailable',
      'switched',
    ] as const)('clears the workspace Stop retry prompt when %s', async reason => {
      let notifyStateChange = (): void => {
        throw new Error('Expected service state subscription');
      };
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getCloudStatus.mockReturnValue({ type: 'preparing', step: 'clone' });
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const message = 'Could not stop workspace preparation. Try Stop again.';
      mockSession.interrupt.mockRejectedValueOnce(
        Object.assign(new Error(message), { data: { code: 'CONFLICT' } })
      );
      await mgr.switchSession(kiloId('ses-1'));
      await mgr.interrupt();
      expect(atomValue(config.store, mgr.atoms.statusIndicator)).toMatchObject({ message });

      if (reason === 'switched') {
        await mgr.switchSession(kiloId('ses-2'));
      } else if (reason === 'workspace settled') {
        mockSessionCallbacks.onEvent?.({
          type: 'workspace.preparation.settled',
          cloudSessionId: 'agent-1',
        });
      } else {
        if (reason === 'stopped')
          mockSession.state.getStatus.mockReturnValue({ type: 'interrupted' });
        if (reason === 'disconnected')
          mockSession.state.getStatus.mockReturnValue({ type: 'disconnected' });
        if (reason === 'interrupt unavailable') mockSession.canInterrupt = false;
        notifyStateChange();
      }

      expect(config.store.get(mgr.atoms.statusIndicator)?.message).not.toBe(message);
    });

    it('calls session.interrupt and sets info indicator', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.interrupt();

      expect(mockSession.interrupt).toHaveBeenCalledTimes(1);
      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toEqual(
        expect.objectContaining({
          type: 'info',
          message: 'Session stopped',
          code: 'session-stopped',
        })
      );
    });

    it('shows error indicator on failure without poisoning errorAtom', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSession.interrupt.mockRejectedValueOnce(new Error('interrupt failed'));
      await mgr.interrupt();

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Failed to stop execution',
          code: 'failed-to-stop-execution',
        })
      );
    });

    it('restores canSend and canInterrupt on interrupt failure', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.canInterrupt)).toBe(true);

      mockSession.interrupt.mockRejectedValueOnce(new Error('transient failure'));
      await mgr.interrupt();

      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.canInterrupt)).toBe(true);
    });

    it('restores canSend and canInterrupt on interrupt success without external events', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.canInterrupt)).toBe(true);

      mockSession.interrupt.mockResolvedValueOnce({});
      await mgr.interrupt();

      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.canInterrupt)).toBe(true);
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
    });

    it('keeps Stop disabled after an acknowledged interrupt until the turn leaves retrying', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSession.state.getActivity.mockReturnValue({
        type: 'retrying',
        attempt: 1,
        message: 'Overloaded',
      });
      notifyStateChange?.();
      expect(config.store.get(mgr.atoms.canInterrupt)).toBe(true);

      mockSession.interrupt.mockResolvedValueOnce({});
      await mgr.interrupt();
      expect(config.store.get(mgr.atoms.canInterrupt)).toBe(false);
      notifyStateChange?.();
      expect(config.store.get(mgr.atoms.canInterrupt)).toBe(false);

      mockSession.state.getActivity.mockReturnValue({ type: 'idle' });
      notifyStateChange?.();
      expect(config.store.get(mgr.atoms.canInterrupt)).toBe(true);
      mgr.destroy();
    });

    it('re-enables canSend after interrupt even when session.canSend is briefly false', async () => {
      // Remote ownerConnectionId can clear during the interrupt round-trip;
      // the composer must not stay locked until the next heartbeat.
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSession.canSend = false;
      mockSession.interrupt.mockResolvedValueOnce({});
      await mgr.interrupt();

      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.isStreaming)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.isReadOnly)).toBe(false);
    });

    it('holds canSend unlocked when a post-interrupt state tick still reports canSend false', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getActivity.mockReturnValue({ type: 'busy' });

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.isStreaming)).toBe(true);

      mockSession.canSend = false;
      mockSession.interrupt.mockImplementation(async () => {
        mockSession.state.getActivity.mockReturnValue({ type: 'idle' });
        notifyStateChange?.();
      });
      await mgr.interrupt();

      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.isStreaming)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.isReadOnly)).toBe(false);

      notifyStateChange?.();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      mockSession.canSend = true;
      notifyStateChange?.();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
    });

    it('is a no-op without active session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.interrupt();

      expect(mockSession.interrupt).not.toHaveBeenCalled();
    });

    it('does NOT call session.disconnect after interrupt', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.interrupt();

      expect(mockSession.disconnect).not.toHaveBeenCalled();
    });

    it('disables canSendAtom immediately on interrupt', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      void mgr.interrupt();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(false);
    });

    it('disables canInterruptAtom immediately on interrupt', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.canInterrupt)).toBe(true);

      void mgr.interrupt();
      expect(atomValue<boolean>(config.store, mgr.atoms.canInterrupt)).toBe(false);
    });

    it('session remains usable after interrupt — send does not throw', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.interrupt();

      mockSession.send.mockResolvedValue({});
      await expect(
        mgr.send({
          payload: {
            type: 'prompt',
            prompt: 'follow-up message',
            mode: 'code',
            model: 'claude-3-5-sonnet',
          },
        })
      ).resolves.not.toThrow();
      expect(mockSession.send).toHaveBeenCalledTimes(1);
    });

    it('holds canSend after ACK when session.canSend is true at ACK then flips false', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getActivity.mockReturnValue({ type: 'busy' });

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.isStreaming)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      // canSend is true at interrupt ACK time — the old synchronous clear path
      // (restoreAfterInterrupt mirroring session.canSend) would have wrongly
      // dropped the latch here because canSend was still true. The mock
      // interrupt resolves without changing canSend, so the pre-ACK state
      // is identical to the post-ACK state, exposing any code that
      // gate-checks canSend inside restoreAfterInterrupt.
      mockSession.canSend = true;
      mockSession.interrupt.mockImplementation(async () => {
        mockSession.state.getActivity.mockReturnValue({ type: 'idle' });
      });
      await mgr.interrupt();

      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue<boolean>(config.store, mgr.atoms.isStreaming)).toBe(false);

      // Now flip canSend false AFTER the latch is armed. This is the "owner
      // disconnected between ACK and next heartbeat" race that the latch
      // exists to protect against.
      mockSession.canSend = false;
      notifyStateChange?.();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      mockSession.canSend = true;
      notifyStateChange?.();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      mockSession.canSend = false;
      notifyStateChange?.();
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(false);
    });

    it('disconnect clears interrupt unlock latch and uses normal canSend semantics', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getActivity.mockReturnValue({ type: 'idle' });

      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      // Arm the latch: interrupt with canSend=false (forces latch but doesn't clear).
      mockSession.canSend = false;
      mockSession.interrupt.mockResolvedValueOnce({});
      mockSession.state.getActivity.mockReturnValue({ type: 'busy' });
      await mgr.interrupt();

      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);

      mockSession.state.getActivity.mockReturnValue({ type: 'idle' });
      mockSession.state.getStatus.mockReturnValue({ type: 'disconnected' });
      notifyStateChange?.();

      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.isReadOnly)).toBe(false);
    });

    it('repaints the bottom bar from reconnecting warning to terminal loss and back', async () => {
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });

      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      // The recoverable drop paints the non-error reconnecting line.
      mockSession.state.getActivity.mockReturnValue({ type: 'idle' });
      mockSession.state.getStatus.mockReturnValue({
        type: 'disconnected',
        reconnecting: true,
      });
      notifyStateChange?.();

      const warning = atomValue<{ type: string; message: string; code?: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(warning).toMatchObject({
        type: 'warning',
        code: 'agent-connection-reconnecting',
      });

      // The spent retry budget is the same `disconnected` type: the repaint
      // gate must still re-project, so the reader gets the canonical loss
      // line instead of an endless "Reconnecting…".
      mockSession.state.getStatus.mockReturnValue({
        type: 'disconnected',
        code: 'connection-lost',
      });
      notifyStateChange?.();

      const loss = atomValue<{ type: string; message: string; code?: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(loss).toMatchObject({
        type: 'error',
        code: 'connection-lost',
      });

      // A live connection is the one proof either state is over: the line
      // clears and the stale error atom goes with it.
      mockSessionCallbacks.onError?.('Connection lost. Please retry in a moment.');
      mockSession.state.getStatus.mockReturnValue({ type: 'idle' });
      notifyStateChange?.();

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.statusIndicator)).toBeNull();
    });

    it('suppresses Aborted onError from the interrupted session so errorAtom stays clear', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.interrupt.mockImplementation(async () => {
        mockSessionCallbacks.onError?.('Aborted');
      });
      await mgr.interrupt();

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toEqual(
        expect.objectContaining({
          type: 'info',
          message: 'Session stopped',
          code: 'session-stopped',
        })
      );
    });

    it('still surfaces a non-Aborted onError from the interrupted session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.interrupt.mockImplementation(async () => {
        mockSessionCallbacks.onError?.('Connection to agent lost');
      });
      await mgr.interrupt();

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe(
        'Connection to agent lost'
      );
    });

    it('does not suppress Aborted onError when no interrupt is pending', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onError?.('Aborted');

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe('Aborted');
    });

    it('ignores Aborted from a superseded session after switchSession', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const firstSessionOnError = mockSessionCallbacks.onError;
      expect(firstSessionOnError).toBeDefined();

      mockSession.interrupt.mockImplementation(async () => {});
      const interruptPromise = mgr.interrupt();

      await mgr.switchSession(kiloId('ses-2'));

      firstSessionOnError?.('Aborted');

      // The retired open no longer owns the transcript or its error state, so
      // its Aborted never reaches the active session's errorAtom.
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();

      await interruptPromise;
    });

    it('stale Aborted from distinct old session does not consume the current interrupt guard', async () => {
      // The shared mock factory returns the same object for every session,
      // so `pendingInterruptSession === session` always matches. This test
      // overrides the first factory call with a distinct identity via
      // Object.create so the guard can distinguish A from B. After
      // switching to B and arming its guard, session A's stale Aborted
      // must NOT consume B's guard.
      type SF = (cfg: Parameters<typeof createCloudAgentSession>[0]) => MockSession;
      const defaultFactory = (createCloudAgentSession as jest.Mock).getMockImplementation() as
        | SF
        | undefined;
      expect(defaultFactory).toBeDefined();

      (createCloudAgentSession as jest.Mock).mockImplementationOnce((cfg: Parameters<SF>[0]) => {
        // Return a distinct-wrapper that delegates to mockSession.
        // The onError closure in switchSession captures this wrapper,
        // so pendingInterruptSession === session correctly distinguishes
        // session A from session B (the raw mockSession).
        const session = defaultFactory!(cfg);
        return Object.create(session) as MockSession;
      });

      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const sessionAOnError = mockSessionCallbacks.onError;
      expect(sessionAOnError).toBeDefined();

      mockSession.interrupt.mockImplementation(async () => {});
      await mgr.interrupt();

      await mgr.switchSession(kiloId('ses-2'));

      mockSession.canInterrupt = true;
      mockSession.interrupt.mockResolvedValueOnce({});
      await mgr.interrupt();

      sessionAOnError?.('Aborted');
      // A retired open's Aborted is dropped, so B's armed guard is untouched.
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();

      mockSessionCallbacks.onError?.('Aborted');
      // B's own guard is still armed: its Aborted is the one that is suppressed.
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
    });

    it('clears the abort guard on destroy so a fresh open is not suppressed', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const firstSessionOnError = mockSessionCallbacks.onError;
      expect(firstSessionOnError).toBeDefined();

      mockSession.interrupt.mockImplementation(async () => {});
      const interruptPromise = mgr.interrupt();

      mgr.destroy();

      firstSessionOnError?.('Aborted');
      // The destroyed open is inert: neither its Aborted nor its interrupt
      // guard can reach the store.
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();

      await interruptPromise;

      await mgr.switchSession(kiloId('ses-2'));
      mockSessionCallbacks.onError?.('Aborted');
      // No leaked guard suppresses the fresh open's own Aborted.
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe('Aborted');
    });

    it('suppresses Aborted emitted after interrupt settles so errorAtom stays clear', async () => {
      // The real timing gap: interrupt RPC settles, finally clears the guard,
      // THEN the WebSocket delivers onError('Aborted'). The one-shot guard
      // must persist past the finally so the late Aborted is still suppressed.
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.interrupt.mockResolvedValueOnce({});
      await mgr.interrupt();

      mockSessionCallbacks.onError?.('Aborted');

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toEqual(
        expect.objectContaining({
          type: 'info',
          message: 'Session stopped',
          code: 'session-stopped',
        })
      );
    });

    it('surfaces non-Aborted error emitted after interrupt settles', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.interrupt.mockResolvedValueOnce({});
      await mgr.interrupt();

      mockSessionCallbacks.onError?.('Connection to agent lost');

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe(
        'Connection to agent lost'
      );
    });

    it('state recovery to busy preserves the expected abort guard', async () => {
      // After the session recovers (activity → busy), the guard must survive
      // inside the suppression window — a delayed Aborted from the prior
      // interrupt must still be suppressed to avoid re-bricking the composer.
      let notifyStateChange: (() => void) | undefined;
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });

      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.interrupt.mockResolvedValueOnce({});
      await mgr.interrupt();

      mockSession.state.getActivity.mockReturnValue({ type: 'busy' });
      notifyStateChange?.();

      mockSessionCallbacks.onError?.('Aborted');
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();

      mockSessionCallbacks.onError?.('Connection to agent lost');
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe(
        'Connection to agent lost'
      );
    });

    it('clears the abort guard when the interrupt call rejects', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSession.interrupt.mockRejectedValueOnce(new Error('stop failed'));
      await mgr.interrupt();

      mockSessionCallbacks.onError?.('Aborted');

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe('Aborted');
    });

    it('surfaces an Aborted that arrives after the suppression window', async () => {
      jest.useFakeTimers();
      try {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));

        mockSession.interrupt.mockResolvedValueOnce({});
        await mgr.interrupt();

        await jest.advanceTimersByTimeAsync(INTERRUPT_ABORT_SUPPRESSION_MS);

        mockSessionCallbacks.onError?.('Aborted');

        expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe('Aborted');
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps the newer suppression window when two interrupt calls overlap', async () => {
      jest.useFakeTimers();
      try {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));

        const gates: Array<() => void> = [];
        mockSession.interrupt.mockImplementation(
          () =>
            new Promise<void>(resolve => {
              gates.push(resolve);
            })
        );

        const first = mgr.interrupt();
        const second = mgr.interrupt();
        gates[0]?.();
        await jest.advanceTimersByTimeAsync(0);

        // The second call settles 20s later, so its window ends 20s after the
        // first one's.
        await jest.advanceTimersByTimeAsync(20_000);
        gates[1]?.();
        await jest.advanceTimersByTimeAsync(0);

        // Past the first call's expiry, inside the second call's window.
        await jest.advanceTimersByTimeAsync(INTERRUPT_ABORT_SUPPRESSION_MS - 20_000 + 1_000);
        mockSessionCallbacks.onError?.('Aborted');
        expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();

        await jest.advanceTimersByTimeAsync(INTERRUPT_ABORT_SUPPRESSION_MS);
        mockSessionCallbacks.onError?.('Aborted');
        expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe('Aborted');

        await first;
        await second;
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('createAndStart', () => {
    it('calls prepare then initiate then switchSession', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const input = {
        prompt: 'Fix the bug',
        mode: 'code',
        model: 'claude-3-5-sonnet',
        githubRepo: 'test/repo',
      };

      await mgr.createAndStart(input);

      expect(config.prepare).toHaveBeenCalledWith({
        ...input,
        initialMessageId: expect.stringMatching(/^msg_/),
      });
      const prepareMock = jest.mocked(config.prepare);
      const preparedInput = prepareMock.mock.calls[0]?.[0];
      expect(preparedInput?.initialMessageId).toEqual(expect.stringMatching(/^msg_/));
      expect(config.initiate).toHaveBeenCalledWith({
        cloudAgentSessionId: cloudAgentId('agent-new'),
      });
      expect(config.fetchSession).toHaveBeenCalledWith(kiloId('ses-new'));
    });

    it('adopts root session ID reported by session.created even if it differs', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.createAndStart({
        prompt: 'Fix the bug',
        mode: 'code',
        model: 'claude-3-5-sonnet',
      });

      const realRootId = 'ses-real-root';
      mockSessionCallbacks.onSessionCreated?.({ id: realRootId });

      if (!latestStorage) throw new Error('expected session storage');
      const rootMessage = createStoredMessage('msg-1', realRootId, 'assistant');
      latestStorage.upsertMessage(rootMessage.info);

      expect(atomValue(config.store, mgr.atoms.messagesList)).toEqual([rootMessage]);
    });

    it('sets error indicator on prepare failure', async () => {
      const config = createMockConfig({
        prepare: jest.fn().mockRejectedValue({ data: { code: 'PAYMENT_REQUIRED' } }),
      });
      const mgr = createSessionManager(config);

      await mgr.createAndStart({
        prompt: 'Fix',
        mode: 'code',
        model: 'claude-3-5-sonnet',
      });

      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toEqual(
        expect.objectContaining({
          type: 'error',
          message: 'Insufficient credits. Please add at least $1 to continue using Cloud Agent.',
          code: 'insufficient-credits',
        })
      );
      expect(config.initiate).not.toHaveBeenCalled();
    });
  });

  describe('activeQuestion / activePermission', () => {
    it('onQuestionAsked queues asks and keeps the oldest active', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const questions = [
        {
          question: 'Pick a color',
          header: 'Color',
          options: [
            { label: 'Red', description: '' },
            { label: 'Blue', description: '' },
          ],
        },
      ];
      mockSessionCallbacks.onQuestionAsked?.('req-1', questions);
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toEqual({
        requestId: 'req-1',
        questions,
      });

      const questions2 = [{ question: 'Pick a shape', header: 'Shape', options: [] }];
      mockSessionCallbacks.onQuestionAsked?.('req-2', questions2);
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toEqual({
        requestId: 'req-1',
        questions,
      });
      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(2);
    });

    it('onQuestionResolved clears activeQuestion', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const questions = [{ question: 'Pick one', header: 'Q', options: [] }];
      mockSessionCallbacks.onQuestionAsked?.('req-1', questions);
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).not.toBeNull();

      mockSessionCallbacks.onQuestionResolved?.('req-1');
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toBeNull();
    });

    it('tracks unreadable question notices from the service state', async () => {
      let notifyStateChange: (() => void) | undefined;
      const unreadable = jest.fn<readonly { requestId: string }[], []>(() => []);
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getUnreadableQuestions.mockImplementation(unreadable);
      try {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        expect(atomValue(config.store, mgr.atoms.unreadableQuestions)).toEqual([]);

        unreadable.mockReturnValue([{ requestId: 'req-1' }, { requestId: 'req-2' }]);
        notifyStateChange?.();
        expect(atomValue(config.store, mgr.atoms.unreadableQuestions)).toEqual([
          { requestId: 'req-1' },
          { requestId: 'req-2' },
        ]);

        // A fresh array with the same ids in the same order keeps the atom
        // identity, so unrelated state notifications do not repaint the notice.
        unreadable.mockImplementation(() => [{ requestId: 'req-1' }, { requestId: 'req-2' }]);
        const stable = atomValue(config.store, mgr.atoms.unreadableQuestions);
        notifyStateChange?.();
        expect(atomValue(config.store, mgr.atoms.unreadableQuestions)).toBe(stable);

        unreadable.mockReturnValue([]);
        notifyStateChange?.();
        expect(atomValue(config.store, mgr.atoms.unreadableQuestions)).toEqual([]);
        mgr.destroy();
      } finally {
        mockSession.state.getUnreadableQuestions.mockImplementation(() => []);
      }
    });

    it('tracks unreadable permission notices from the service state', async () => {
      let notifyStateChange: (() => void) | undefined;
      const unreadable = jest.fn<readonly { requestId: string }[], []>(() => []);
      mockSession.state.subscribe.mockImplementation(callback => {
        notifyStateChange = callback;
        callback();
        return () => {};
      });
      mockSession.state.getUnreadablePermissions.mockImplementation(unreadable);
      try {
        const config = createMockConfig();
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        expect(atomValue(config.store, mgr.atoms.unreadablePermissions)).toEqual([]);

        unreadable.mockReturnValue([{ requestId: 'perm-1' }, { requestId: 'perm-2' }]);
        notifyStateChange?.();
        expect(atomValue(config.store, mgr.atoms.unreadablePermissions)).toEqual([
          { requestId: 'perm-1' },
          { requestId: 'perm-2' },
        ]);

        // A fresh array with the same ids in the same order keeps the atom
        // identity, so unrelated state notifications do not repaint the notice.
        unreadable.mockImplementation(() => [{ requestId: 'perm-1' }, { requestId: 'perm-2' }]);
        const stable = atomValue(config.store, mgr.atoms.unreadablePermissions);
        notifyStateChange?.();
        expect(atomValue(config.store, mgr.atoms.unreadablePermissions)).toBe(stable);

        unreadable.mockReturnValue([]);
        notifyStateChange?.();
        expect(atomValue(config.store, mgr.atoms.unreadablePermissions)).toEqual([]);
        mgr.destroy();
      } finally {
        mockSession.state.getUnreadablePermissions.mockImplementation(() => []);
      }
    });

    it('onPermissionAsked queues asks and keeps the oldest active', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onPermissionAsked?.('req-1', 'write', ['*.ts'], {}, []);
      expect(atomValue(config.store, mgr.atoms.activePermission)).toEqual({
        requestId: 'req-1',
        permission: 'write',
        patterns: ['*.ts'],
        metadata: {},
        always: [],
      });

      mockSessionCallbacks.onPermissionAsked?.('req-2', 'bash', ['**'], { command: 'rm' }, [
        'write',
      ]);
      expect(atomValue(config.store, mgr.atoms.activePermission)).toEqual({
        requestId: 'req-1',
        permission: 'write',
        patterns: ['*.ts'],
        metadata: {},
        always: [],
      });
      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(2);
    });

    it('onPermissionResolved clears activePermission', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onPermissionAsked?.('req-1', 'write', [], {}, []);
      expect(atomValue(config.store, mgr.atoms.activePermission)).not.toBeNull();

      mockSessionCallbacks.onPermissionResolved?.('req-1');
      expect(atomValue(config.store, mgr.atoms.activePermission)).toBeNull();
    });

    it('onPermissionResolved advances head to the next entry', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onPermissionAsked?.('req-1', 'write', ['*.ts'], {}, []);
      mockSessionCallbacks.onPermissionAsked?.('req-2', 'bash', ['**'], { command: 'rm' }, [
        'write',
      ]);
      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(2);

      mockSessionCallbacks.onPermissionResolved?.('req-1');
      expect(atomValue(config.store, mgr.atoms.activePermission)).toEqual({
        requestId: 'req-2',
        permission: 'bash',
        patterns: ['**'],
        metadata: { command: 'rm' },
        always: ['write'],
      });
      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(1);
    });

    it('onPermissionResolved with unknown id preserves the queue', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onPermissionAsked?.('req-1', 'write', [], {}, []);
      mockSessionCallbacks.onPermissionResolved?.('req-unknown');

      expect(atomValue(config.store, mgr.atoms.activePermission)).toEqual({
        requestId: 'req-1',
        permission: 'write',
        patterns: [],
        metadata: {},
        always: [],
      });
      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(1);
    });

    it('a repeat onPermissionAsked with the same id keeps length 1 and replaces the payload', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onPermissionAsked?.('req-1', 'write', ['*.ts'], {}, []);
      mockSessionCallbacks.onPermissionAsked?.(
        'req-1',
        'edit',
        ['**/*.js'],
        { reason: 'changed' },
        ['read']
      );

      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(1);
      expect(atomValue(config.store, mgr.atoms.activePermission)).toEqual({
        requestId: 'req-1',
        permission: 'edit',
        patterns: ['**/*.js'],
        metadata: { reason: 'changed' },
        always: ['read'],
      });
    });

    it('onQuestionResolved advances head to the next entry', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const q1 = [
        { question: 'Pick a color', header: 'Color', options: [{ label: 'Red', description: '' }] },
      ];
      const q2 = [
        {
          question: 'Pick a shape',
          header: 'Shape',
          options: [{ label: 'Circle', description: '' }],
        },
      ];
      mockSessionCallbacks.onQuestionAsked?.('req-1', q1);
      mockSessionCallbacks.onQuestionAsked?.('req-2', q2);
      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(2);

      mockSessionCallbacks.onQuestionResolved?.('req-1');
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toEqual({
        requestId: 'req-2',
        questions: q2,
      });
      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(1);
    });

    it('onQuestionResolved with unknown id preserves the queue', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const q1 = [
        { question: 'Pick a color', header: 'Color', options: [{ label: 'Red', description: '' }] },
      ];
      mockSessionCallbacks.onQuestionAsked?.('req-1', q1);
      mockSessionCallbacks.onQuestionResolved?.('req-unknown');

      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toEqual({
        requestId: 'req-1',
        questions: q1,
      });
      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(1);
    });

    it('a repeat onQuestionAsked with the same id keeps length 1 and replaces the payload', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const q1 = [
        { question: 'Pick a color', header: 'Color', options: [{ label: 'Red', description: '' }] },
      ];
      const q2 = [
        {
          question: 'Pick a shape',
          header: 'Shape',
          options: [{ label: 'Circle', description: '' }],
        },
      ];
      mockSessionCallbacks.onQuestionAsked?.('req-1', q1);
      mockSessionCallbacks.onQuestionAsked?.('req-1', q2);

      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(1);
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toEqual({
        requestId: 'req-1',
        questions: q2,
      });
    });

    it('onQuestionAsked with undefined questions leaves the queue empty', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onQuestionAsked?.('req-1', undefined);

      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(0);
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toBeNull();
    });

    it('onSuggestionAsked sets activeSuggestion with callId', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const actions = [{ label: 'Review', prompt: '/local-review' }];
      mockSessionCallbacks.onSuggestionAsked?.('sug-1', 'Review?', actions, 'call-1');
      expect(atomValue(config.store, mgr.atoms.activeSuggestion)).toEqual({
        requestId: 'sug-1',
        text: 'Review?',
        actions,
        callId: 'call-1',
      });
    });

    it('onSuggestionResolved clears activeSuggestion', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onSuggestionAsked?.('sug-1', 'Review?', [], 'call-1');
      expect(atomValue(config.store, mgr.atoms.activeSuggestion)).not.toBeNull();

      mockSessionCallbacks.onSuggestionResolved?.('sug-1');
      expect(atomValue(config.store, mgr.atoms.activeSuggestion)).toBeNull();
    });

    it('acceptSuggestion forwards to session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      await mgr.acceptSuggestion('sug-1', 0);

      expect(mockSession.acceptSuggestion).toHaveBeenCalledWith({ requestId: 'sug-1', index: 0 });
    });

    it('dismissSuggestion forwards to session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      await mgr.dismissSuggestion('sug-2');

      expect(mockSession.dismissSuggestion).toHaveBeenCalledWith({ requestId: 'sug-2' });
    });

    it('destroy clears activeQuestion, activePermission, pendingQuestions, and pendingPermissions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onQuestionAsked?.('req-q', [
        { question: 'Q?', header: 'Q', options: [] },
      ]);
      mockSessionCallbacks.onPermissionAsked?.('req-p', 'write', [], {}, []);
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).not.toBeNull();
      expect(atomValue(config.store, mgr.atoms.activePermission)).not.toBeNull();
      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(1);
      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(1);

      mgr.destroy();

      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.activePermission)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(0);
      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(0);
    });

    it('switchSession clears activeQuestion, activePermission, pendingQuestions, and pendingPermissions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onQuestionAsked?.('req-q', [
        { question: 'Q?', header: 'Q', options: [] },
      ]);
      mockSessionCallbacks.onPermissionAsked?.('req-p', 'write', [], {}, []);
      expect(atomValue(config.store, mgr.atoms.activeQuestion)).not.toBeNull();
      expect(atomValue(config.store, mgr.atoms.activePermission)).not.toBeNull();
      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(1);
      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(1);

      await mgr.switchSession(kiloId('ses-2'));

      expect(atomValue(config.store, mgr.atoms.activeQuestion)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.activePermission)).toBeNull();
      expect(atomValue(config.store, mgr.atoms.pendingQuestions)).toHaveLength(0);
      expect(atomValue(config.store, mgr.atoms.pendingPermissions)).toHaveLength(0);
    });

    it('switchSession clears availableCommands immediately', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const mockedCreate = jest.mocked(createCloudAgentSession);
      const sessionConfig = mockedCreate.mock.calls[0][0];
      sessionConfig.onEvent?.({
        type: 'commands.available',
        commands: [{ name: 'review', description: 'Review code', hints: [] }],
      });
      expect(
        atomValue<{ name: string; description: string }[]>(
          config.store,
          mgr.atoms.availableCommands
        )
      ).toHaveLength(1);

      const switchPromise = mgr.switchSession(kiloId('ses-2'));
      expect(
        atomValue<{ name: string; description: string }[]>(
          config.store,
          mgr.atoms.availableCommands
        )
      ).toHaveLength(0);

      await switchPromise;
    });
  });

  describe('clearError', () => {
    it('resets error atom and status indicator', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      config.store.set(mgr.atoms.error, 'some error');
      config.store.set(mgr.atoms.statusIndicator, {
        type: 'error',
        message: 'some error',
        timestamp: Date.now(),
      });
      mgr.clearError();

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toBeNull();
    });
  });

  describe('destroy', () => {
    it('clears all atoms and nulls activeSessionId', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<string | null>(config.store, mgr.atoms.sessionId)).toBe('agent-1');

      mgr.destroy();

      expect(atomValue<string | null>(config.store, mgr.atoms.sessionId)).toBeNull();
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoading)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.isStreaming)).toBe(false);
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
      expect(atomValue<unknown>(config.store, mgr.atoms.sessionConfig)).toBeNull();

      await mgr.switchSession(kiloId('ses-2'));
      expect(atomValue<string | null>(config.store, mgr.atoms.sessionId)).toBe('agent-1');
    });
  });

  describe('service state integration', () => {
    it('keeps the published pending map across preparation and question events', async () => {
      const config = createMockConfig();
      const state = createServiceState({ rootSessionId: 'ses-1' });
      const originalState = mockSession.state;
      mockSession.state = state as unknown as MockSession['state'];
      try {
        const mgr = createSessionManager(config);
        await mgr.switchSession(kiloId('ses-1'));
        const published = atomValue<ReadonlyMap<string, MessageDeliveryState>>(
          config.store,
          mgr.atoms.pendingMessages
        );

        state.process({
          type: 'preparing',
          version: 2,
          attemptId: 'attempt-1',
          triggerMessageId: 'trigger-1',
          action: 'step_output',
          step: 'setup',
          message: 'still working',
        });
        state.process({ type: 'question.asked', requestId: 'q1', questions: [] });

        expect(
          atomValue<ReadonlyMap<string, MessageDeliveryState>>(
            config.store,
            mgr.atoms.pendingMessages
          )
        ).toBe(published);

        state.process({ type: 'cloud.message.queued', messageId: 'm1' });
        expect(
          atomValue<ReadonlyMap<string, MessageDeliveryState>>(
            config.store,
            mgr.atoms.pendingMessages
          ).get('m1')
        ).toEqual({ status: 'queued' });
      } finally {
        mockSession.state = originalState;
      }
    });
  });

  describe('pendingMessages atom', () => {
    async function switchAndCaptureSubscriber(
      config: SessionManagerConfig,
      mgr: ReturnType<typeof createSessionManager>
    ): Promise<() => void> {
      let subscriberCallback: (() => void) | null = null;
      mockSession.state.subscribe.mockImplementation(callback => {
        subscriberCallback = callback;
        callback();
        return () => {};
      });
      await mgr.switchSession(kiloId('ses-1'));
      if (!subscriberCallback) {
        throw new Error('Expected service state subscription callback');
      }
      return subscriberCallback;
    }

    it('starts empty', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const pending = atomValue<ReadonlyMap<string, MessageDeliveryState>>(
        config.store,
        mgr.atoms.pendingMessages
      );
      expect(pending.size).toBe(0);
    });

    it('surfaces queued entries from service state', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const triggerSubscriber = await switchAndCaptureSubscriber(config, mgr);

      const queuedMap: ReadonlyMap<string, MessageDeliveryState> = new Map([
        ['m1', { status: 'queued' }],
      ]);
      mockSession.state.getPendingMessages.mockReturnValue(queuedMap);
      triggerSubscriber();

      const pending = atomValue<ReadonlyMap<string, MessageDeliveryState>>(
        config.store,
        mgr.atoms.pendingMessages
      );
      expect(pending.get('m1')).toEqual({ status: 'queued' });
    });

    it('clears entry when service state completes the message', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const triggerSubscriber = await switchAndCaptureSubscriber(config, mgr);

      mockSession.state.getPendingMessages.mockReturnValue(
        new Map<string, MessageDeliveryState>([['m1', { status: 'queued' }]])
      );
      triggerSubscriber();

      mockSession.state.getPendingMessages.mockReturnValue(new Map());
      triggerSubscriber();

      const pending = atomValue<ReadonlyMap<string, MessageDeliveryState>>(
        config.store,
        mgr.atoms.pendingMessages
      );
      expect(pending.has('m1')).toBe(false);
    });

    it('notifies subscribers when service state mutates the same pending map reference', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const pendingMap = new Map<string, MessageDeliveryState>();
      mockSession.state.getPendingMessages.mockReturnValue(pendingMap);

      const triggerSubscriber = await switchAndCaptureSubscriber(config, mgr);
      const snapshots: string[][] = [];
      const unsubscribe = config.store.sub(mgr.atoms.pendingMessages, () => {
        snapshots.push(
          Array.from(
            atomValue<ReadonlyMap<string, MessageDeliveryState>>(
              config.store,
              mgr.atoms.pendingMessages
            ).keys()
          )
        );
      });

      pendingMap.set('m1', { status: 'queued' });
      triggerSubscriber();
      pendingMap.delete('m1');
      triggerSubscriber();
      unsubscribe();

      expect(snapshots).toEqual([['m1'], []]);
    });

    it('keeps the published map when a notification carries the same delivery entries', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const pendingMap = new Map<string, MessageDeliveryState>([['m1', { status: 'queued' }]]);
      mockSession.state.getPendingMessages.mockReturnValue(pendingMap);

      const triggerSubscriber = await switchAndCaptureSubscriber(config, mgr);
      const published = atomValue<ReadonlyMap<string, MessageDeliveryState>>(
        config.store,
        mgr.atoms.pendingMessages
      );
      const onPendingChange = jest.fn();
      const unsubscribe = config.store.sub(mgr.atoms.pendingMessages, onPendingChange);

      // The service state notifies for every event and mutates one shared map
      // in place, so a preparation step output reaches here with unchanged
      // delivery entries.
      triggerSubscriber();
      triggerSubscriber();
      unsubscribe();

      expect(onPendingChange).not.toHaveBeenCalled();
      expect(
        atomValue<ReadonlyMap<string, MessageDeliveryState>>(
          config.store,
          mgr.atoms.pendingMessages
        )
      ).toBe(published);
    });

    it('publishes a new map when a failed entry changes in place', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const pendingMap = new Map<string, MessageDeliveryState>([
        ['m1', { status: 'failed', error: 'x', reason: 'exhausted', attempts: 1 }],
      ]);
      mockSession.state.getPendingMessages.mockReturnValue(pendingMap);

      const triggerSubscriber = await switchAndCaptureSubscriber(config, mgr);

      pendingMap.set('m1', { status: 'failed', error: 'x', reason: 'exhausted', attempts: 2 });
      triggerSubscriber();

      expect(
        atomValue<ReadonlyMap<string, MessageDeliveryState>>(
          config.store,
          mgr.atoms.pendingMessages
        ).get('m1')
      ).toEqual({ status: 'failed', error: 'x', reason: 'exhausted', attempts: 2 });
    });

    it('leaves failedPromptAtom null when a queued message transitions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const triggerSubscriber = await switchAndCaptureSubscriber(config, mgr);

      mockSession.state.getPendingMessages.mockReturnValue(
        new Map<string, MessageDeliveryState>([['m1', { status: 'queued' }]])
      );
      triggerSubscriber();

      mockSession.state.getPendingMessages.mockReturnValue(new Map());
      triggerSubscriber();

      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBeNull();
    });

    it('clears pendingMessages on destroy', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const triggerSubscriber = await switchAndCaptureSubscriber(config, mgr);

      mockSession.state.getPendingMessages.mockReturnValue(
        new Map<string, MessageDeliveryState>([['m1', { status: 'queued' }]])
      );
      triggerSubscriber();

      mgr.destroy();

      const pending = atomValue<ReadonlyMap<string, MessageDeliveryState>>(
        config.store,
        mgr.atoms.pendingMessages
      );
      expect(pending.size).toBe(0);
    });

    it('clearFailedMessage removes one id from the atom and service state', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      const triggerSubscriber = await switchAndCaptureSubscriber(config, mgr);

      mockSession.state.getPendingMessages.mockReturnValue(
        new Map<string, MessageDeliveryState>([
          ['m1', { status: 'failed', error: 'x', reason: 'exhausted', attempts: 5 }],
          ['m2', { status: 'failed', error: 'y', reason: 'execution' }],
        ])
      );
      triggerSubscriber();

      mgr.clearFailedMessage('m1');

      const pending = atomValue<ReadonlyMap<string, MessageDeliveryState>>(
        config.store,
        mgr.atoms.pendingMessages
      );
      expect(pending.has('m1')).toBe(false);
      expect(pending.get('m2')).toEqual({ status: 'failed', error: 'y', reason: 'execution' });
      expect(mockSession.state.clearFailedMessage).toHaveBeenCalledWith('m1');
    });

    it('clears the terminal error when the retried failure held it', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await switchAndCaptureSubscriber(config, mgr);

      config.store.set(mgr.atoms.error, 'The message could not be delivered');
      mockSession.state.clearFailedMessage.mockReturnValueOnce(true);

      mgr.clearFailedMessage('m1');

      // The service undid the failure that reached `errorAtom` through
      // `config.onError`, so the banner must not outlive the accepted retry.
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
    });

    it('keeps the banner when the retried failure did not hold the error', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await switchAndCaptureSubscriber(config, mgr);

      config.store.set(mgr.atoms.error, 'Session terminated');
      mockSession.state.clearFailedMessage.mockReturnValueOnce(false);

      mgr.clearFailedMessage('m1');

      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe('Session terminated');
    });

    it('deletes a client-materialised failed row so a retry cannot duplicate it', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await switchAndCaptureSubscriber(config, mgr);

      const storage = mockSession.storage;
      if (!storage) throw new Error('expected session storage');
      storage.upsertMessage(
        stubUserMessage({ id: 'm-synthetic', sessionID: 'ses-1', synthetic: true })
      );

      mgr.clearFailedMessage('m-synthetic');

      // The accepted re-send supersedes the local ghost; deleting it also keeps
      // it gone across a relaunch.
      expect(storage.getMessageInfo('m-synthetic')).toBeUndefined();
    });

    it('keeps a server-confirmed failed row', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await switchAndCaptureSubscriber(config, mgr);

      const storage = mockSession.storage;
      if (!storage) throw new Error('expected session storage');
      storage.upsertMessage(stubUserMessage({ id: 'm-confirmed', sessionID: 'ses-1' }));

      mgr.clearFailedMessage('m-confirmed');

      // Server history is not this path's to delete; only the client ghost is.
      expect(storage.getMessageInfo('m-confirmed')?.role).toBe('user');
    });
  });

  describe('resolved delivery failures', () => {
    function lastSessionConfig() {
      return jest.mocked(createCloudAgentSession).mock.calls.at(-1)?.[0];
    }

    it('seeds the resolved ids from the durable reader and persists a retry', async () => {
      const persistResolvedDeliveryFailure = jest.fn();
      const config = createMockConfig({
        readResolvedDeliveryFailures: jest.fn().mockResolvedValue(['m-original']),
        persistResolvedDeliveryFailure,
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      // The durable read is not awaited on the open path: let its microtask land.
      await Promise.resolve();

      const sessionConfig = lastSessionConfig();
      expect(sessionConfig?.isDeliveryFailureResolved?.('m-original')).toBe(true);
      expect(sessionConfig?.isDeliveryFailureResolved?.('m-other')).toBe(false);

      mgr.clearFailedMessage('m-other');

      expect(persistResolvedDeliveryFailure).toHaveBeenCalledWith(kiloId('ses-1'), 'm-other');
      expect(sessionConfig?.isDeliveryFailureResolved?.('m-other')).toBe(true);
    });

    it('persists a retry under the session that owns the row, not the switched-to one', async () => {
      const persistResolvedDeliveryFailure = jest.fn();
      const config = createMockConfig({
        readResolvedDeliveryFailures: jest.fn().mockResolvedValue([]),
        persistResolvedDeliveryFailure,
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.switchSession(kiloId('ses-2'));

      // The re-send was accepted on `ses-1` while the user switched to `ses-2`,
      // so the caller passes the session that owned the retried row.
      mgr.clearFailedMessage('m-other', kiloId('ses-1'));

      expect(persistResolvedDeliveryFailure).toHaveBeenCalledWith(kiloId('ses-1'), 'm-other');
      // The switched-to session keeps its own transcript: another session's
      // failure id must not clear an entry in its state.
      expect(mockSession.state.clearFailedMessage).not.toHaveBeenCalled();
    });

    it('suppresses the replay when the user switches back before the durable write lands', async () => {
      // The durable store never sees the retry: the fire-and-forget write has
      // not landed yet, so both reads return the pre-write list.
      const config = createMockConfig({
        readResolvedDeliveryFailures: jest.fn().mockResolvedValue([]),
        persistResolvedDeliveryFailure: jest.fn(),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.switchSession(kiloId('ses-2'));

      // The re-send was accepted on `ses-1` while the user was on `ses-2`.
      mgr.clearFailedMessage('m-other', kiloId('ses-1'));

      // The user switches straight back. The durable read returns [], but the
      // in-memory record for `ses-1` keeps the resolution, so the session's
      // predicate suppresses the DO's replayed failure.
      await mgr.switchSession(kiloId('ses-1'));

      expect(lastSessionConfig()?.isDeliveryFailureResolved?.('m-other')).toBe(true);
    });

    it('undoes the terminal error a failure pruned by the durable read had set', async () => {
      const read = deferred<readonly string[]>();
      const config = createMockConfig({
        readResolvedDeliveryFailures: jest.fn(() => read.promise),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      // The DO's stored-event replay applied the failure and it became the
      // active turn's terminal error before the durable read resolved.
      mockSessionCallbacks.onMessageFailed?.('m-original', {
        status: 'failed',
        error: 'The message could not be delivered',
        reason: 'exhausted',
      });
      mockSessionCallbacks.onError?.('The message could not be delivered');
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe(
        'The message could not be delivered'
      );

      mockSession.state.clearFailedMessage.mockReturnValueOnce(true);
      read.resolve(['m-original']);
      await read.promise;
      await Promise.resolve();

      expect(mockSession.state.clearFailedMessage).toHaveBeenCalledWith('m-original');
      // The predicate path never reaches `onError`; pruning afterwards must
      // leave the same state, so the error the failure set goes too.
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
    });

    it('reads the durable memory for the session being opened', async () => {
      const readResolvedDeliveryFailures = jest.fn().mockResolvedValue([]);
      const config = createMockConfig({ readResolvedDeliveryFailures });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      expect(readResolvedDeliveryFailures).toHaveBeenCalledWith(kiloId('ses-1'));
    });

    it('prunes a replayed failure that landed before the durable read resolved', async () => {
      const read = deferred<readonly string[]>();
      const config = createMockConfig({
        readResolvedDeliveryFailures: jest.fn(() => read.promise),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const sessionConfig = lastSessionConfig();
      // The DO's stored-event replay delivered the failure first.
      expect(sessionConfig?.isDeliveryFailureResolved?.('m-original')).toBe(false);

      read.resolve(['m-original']);
      await read.promise;
      await Promise.resolve();

      expect(mockSession.state.clearFailedMessage).toHaveBeenCalledWith('m-original');
      expect(sessionConfig?.isDeliveryFailureResolved?.('m-original')).toBe(true);
    });

    it('ignores a durable read that resolves after the session switched', async () => {
      const read = deferred<readonly string[]>();
      const readResolvedDeliveryFailures = jest
        .fn()
        .mockReturnValueOnce(read.promise)
        .mockResolvedValue([]);
      const config = createMockConfig({ readResolvedDeliveryFailures });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.switchSession(kiloId('ses-2'));
      const secondConfig = lastSessionConfig();

      read.resolve(['m-original']);
      await read.promise;
      await Promise.resolve();

      expect(secondConfig?.isDeliveryFailureResolved?.('m-original')).toBe(false);
      expect(mockSession.state.clearFailedMessage).not.toHaveBeenCalledWith('m-original');
    });

    it('projects the seeded durable ids on the resolvedDeliveryFailures atom', async () => {
      // A relaunch: the row a retry superseded is server history and comes back
      // with the snapshot, so the transcript filter needs the durable record.
      const config = createMockConfig({
        readResolvedDeliveryFailures: jest.fn().mockResolvedValue(['m-confirmed']),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await Promise.resolve();

      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.resolvedDeliveryFailures)
      ).toEqual(new Set(['m-confirmed']));
    });

    it('projects an accepted retry on the resolvedDeliveryFailures atom', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mgr.clearFailedMessage('m-confirmed');

      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.resolvedDeliveryFailures).has(
          'm-confirmed'
        )
      ).toBe(true);
    });

    it('projects per session and drops the previous session on a switch', async () => {
      const config = createMockConfig({
        readResolvedDeliveryFailures: jest.fn().mockImplementation(async id => {
          return id === kiloId('ses-1') ? ['m-one'] : ['m-two'];
        }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await Promise.resolve();
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.resolvedDeliveryFailures)
      ).toEqual(new Set(['m-one']));

      // The projection follows the active session: another transcript's
      // superseded id must never hide a row in the switched-to one.
      await mgr.switchSession(kiloId('ses-2'));
      await Promise.resolve();
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.resolvedDeliveryFailures)
      ).toEqual(new Set(['m-two']));
    });

    it('gives a recorded retry a new projection identity, then keeps it stable', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      const before = atomValue<ReadonlySet<string>>(
        config.store,
        mgr.atoms.resolvedDeliveryFailures
      );

      mgr.clearFailedMessage('m-confirmed');
      const after = atomValue<ReadonlySet<string>>(
        config.store,
        mgr.atoms.resolvedDeliveryFailures
      );

      // The record is mutated in place, and jotai notifies a derived atom's
      // subscribers on identity change alone: an unchanged reference would
      // leave the transcript filter seeing the pre-retry set forever.
      expect(after.has('m-confirmed')).toBe(true);
      expect(after).not.toBe(before);
      // Between bumps the identity stays put, so an unrelated render does not
      // recompute the transcript filter.
      expect(atomValue<ReadonlySet<string>>(config.store, mgr.atoms.resolvedDeliveryFailures)).toBe(
        after
      );
    });
  });

  describe('in-flight superseded rows', () => {
    it('keeps the marked id for its owner session across a switch and back', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      // The retry's optimistic row lands before the transport settles, so the
      // row it superseded stops rendering in the same tap.
      mgr.markMessageSuperseded('m-original', kiloId('ses-1'));
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.supersededInFlightMessageIds)
      ).toEqual(new Set(['m-original']));

      // The user switches away while the re-send is still in flight. The
      // switched-to session must not inherit the other transcript's id.
      await mgr.switchSession(kiloId('ses-2'));
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.supersededInFlightMessageIds)
      ).toEqual(new Set());

      // Switching back before the send settles must still hide the row the
      // retry superseded, or the transcript shows both copies of the prompt.
      await mgr.switchSession(kiloId('ses-1'));
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.supersededInFlightMessageIds)
      ).toEqual(new Set(['m-original']));
    });

    it('unmarks the id when the re-send is rejected', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.markMessageSuperseded('m-original', kiloId('ses-1'));

      mgr.unmarkMessageSuperseded('m-original', kiloId('ses-1'));

      // Nothing was delivered: the failed row and its retry control must come
      // back, so the projection is empty again.
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.supersededInFlightMessageIds)
      ).toEqual(new Set());
    });

    it('drops the mark on an unmark of another session, and keeps its own', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.switchSession(kiloId('ses-2'));
      mgr.markMessageSuperseded('m-two', kiloId('ses-2'));

      // A mark recorded while another session is active, then unmarked: its own
      // record is the only one that may be touched.
      mgr.markMessageSuperseded('m-one', kiloId('ses-1'));
      mgr.unmarkMessageSuperseded('m-two', kiloId('ses-1'));

      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.supersededInFlightMessageIds)
      ).toEqual(new Set(['m-two']));
      await mgr.switchSession(kiloId('ses-1'));
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.supersededInFlightMessageIds)
      ).toEqual(new Set(['m-one']));
    });

    it('replaces the mark with the resolved record when the re-send is accepted', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mgr.markMessageSuperseded('m-original', kiloId('ses-1'));

      mgr.clearFailedMessage('m-original', kiloId('ses-1'));

      // The accepted resolution is the durable record, so the row is hidden for
      // the same reason across a relaunch; the in-flight entry is done.
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.supersededInFlightMessageIds)
      ).toEqual(new Set());
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.resolvedDeliveryFailures).has(
          'm-original'
        )
      ).toBe(true);
    });

    it('gives a mark a new projection identity, then keeps it stable', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      const before = atomValue<ReadonlySet<string>>(
        config.store,
        mgr.atoms.supersededInFlightMessageIds
      );

      mgr.markMessageSuperseded('m-original', kiloId('ses-1'));
      const after = atomValue<ReadonlySet<string>>(
        config.store,
        mgr.atoms.supersededInFlightMessageIds
      );

      // The record is mutated in place, so an unchanged reference would leave
      // the transcript filter hiding nothing for the whole round-trip.
      expect(after.has('m-original')).toBe(true);
      expect(after).not.toBe(before);
      expect(
        atomValue<ReadonlySet<string>>(config.store, mgr.atoms.supersededInFlightMessageIds)
      ).toBe(after);
    });
  });

  describe('cancelQueuedMessage', () => {
    it('delegates to the active session without interrupting and returns its { dropped } result', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSession.cancelQueuedMessage.mockResolvedValue({ dropped: true });
      await expect(mgr.cancelQueuedMessage('msg-queued-1')).resolves.toEqual({ dropped: true });

      expect(mockSession.cancelQueuedMessage).toHaveBeenCalledWith('msg-queued-1');
      expect(mockSession.interrupt).not.toHaveBeenCalled();
    });

    it('returns { dropped: false } when no active session exists', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await expect(mgr.cancelQueuedMessage('msg-queued-1')).resolves.toEqual({ dropped: false });
      expect(mockSession.cancelQueuedMessage).not.toHaveBeenCalled();
    });
  });

  describe('createRemoteSession', () => {
    it('returns a branded KiloSessionId and leaves current session/atoms unchanged', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const newId = kiloId('ses_99999999999999999999999999');
      mockSession.createRemoteSession.mockResolvedValue(newId);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      const beforeSessionId = atomValue<string | null>(config.store, mgr.atoms.sessionId);
      const result = await mgr.createRemoteSession();

      expect(result).toBe(newId);
      expect(mockSession.createRemoteSession).toHaveBeenCalledTimes(1);
      expect(atomValue<string | null>(config.store, mgr.atoms.sessionId)).toBe(beforeSessionId);
    });

    it('rejects before traffic with a stable error when there is no active session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await expect(mgr.createRemoteSession()).rejects.toThrow(
        REMOTE_SESSION_CREATION_NOT_SUPPORTED
      );
      expect(mockSession.createRemoteSession).not.toHaveBeenCalled();
    });

    it('rejects before traffic with a stable error for a non-remote session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      await expect(mgr.createRemoteSession()).rejects.toThrow(
        REMOTE_SESSION_CREATION_NOT_SUPPORTED
      );
      expect(mockSession.createRemoteSession).not.toHaveBeenCalled();
    });

    it('rejects before traffic until the active session scope is available', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.createRemoteSession.mockClear();
      // The active session's own row has not landed yet.
      config.store.set(mgr.atoms.fetchedSessionData, {
        ...defaultFetchedSession,
        kiloSessionId: kiloId('ses-2'),
        organizationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      });

      await expect(mgr.createRemoteSession()).rejects.toThrow(
        REMOTE_SESSION_CREATION_SCOPE_UNRESOLVED
      );
      expect(mockSession.createRemoteSession).not.toHaveBeenCalled();
    });

    it('rejects before traffic while the active session has no row yet', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.createRemoteSession.mockClear();
      config.store.set(mgr.atoms.fetchedSessionData, null);

      await expect(mgr.createRemoteSession()).rejects.toThrow(
        REMOTE_SESSION_CREATION_SCOPE_UNRESOLVED
      );
      expect(mockSession.createRemoteSession).not.toHaveBeenCalled();
    });

    it('forwards a caller organization that repeats the active session row', async () => {
      const organizationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          organizationId,
        }),
      });
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_99999999999999999999999999'));

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      await mgr.createRemoteSession({ orgId: organizationId });

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: organizationId })
      );
    });

    it('rejects before traffic when the caller organization differs from the active session row', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          organizationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.createRemoteSession.mockClear();

      await expect(
        mgr.createRemoteSession({ orgId: '11111111-2222-4333-8444-555555555555' })
      ).rejects.toThrow(REMOTE_SESSION_ORGANIZATION_MISMATCH);
      expect(mockSession.createRemoteSession).not.toHaveBeenCalled();
    });

    it('rejects a caller organization before traffic while the active session has no own row', async () => {
      const orgId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

      for (const row of [
        {
          ...defaultFetchedSession,
          kiloSessionId: kiloId('ses-2'),
          organizationId: orgId,
        },
        null,
      ]) {
        const config = createMockConfig();
        const mgr = createSessionManager(config);

        await mgr.switchSession(kiloId('ses-1'));
        mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
        mockSession.createRemoteSession.mockClear();
        config.store.set(mgr.atoms.fetchedSessionData, row);

        await expect(mgr.createRemoteSession({ orgId })).rejects.toThrow(
          REMOTE_SESSION_CREATION_SCOPE_UNRESOLVED
        );
        expect(mockSession.createRemoteSession).not.toHaveBeenCalled();
      }
    });

    it('rejects before traffic with a stable error when the transport lacks createSession capability', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.createRemoteSession.mockRejectedValue(
        new Error(REMOTE_SESSION_CREATION_NOT_SUPPORTED)
      );
      await expect(mgr.createRemoteSession()).rejects.toThrow(
        REMOTE_SESSION_CREATION_NOT_SUPPORTED
      );
    });

    it('forwards inheritance: model from override.selection, agent from sessionConfig.mode, orgId from fetched data', async () => {
      const orgId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          organizationId: orgId,
          mode: 'architect',
        }),
      });
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'));

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mgr.setRemoteModelOverride({
        source: 'cli-catalog',
        selection: {
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
        },
      });

      await mgr.createRemoteSession();

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith({
        agent: 'architect',
        model: {
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
          variant: 'high',
        },
        orgId,
      });
    });

    it('forwards a caller directory to the transport', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_dddddddddddddddddddddddddd'));

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      await mgr.createRemoteSession({ directory: 'child' });

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith(
        expect.objectContaining({ directory: 'child' })
      );
    });

    it('forwards the caller create identity and clone fields to the transport', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_eeeeeeeeeeeeeeeeeeeeeeeeee'));

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      await mgr.createRemoteSession({
        mutationId: 'intent-42',
        cloneFromKiloSessionId: 'ses_source_12345678901234567890',
        cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      });

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith(
        expect.objectContaining({
          mutationId: 'intent-42',
          cloneFromKiloSessionId: 'ses_source_12345678901234567890',
          cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        })
      );
    });

    it('prefers override.selection over observedModel and omits variant when absent', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb'));

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      config.store.set(mgr.atoms.observedModel, {
        model: { providerID: 'openai', modelID: 'gpt-4' },
      });
      mgr.setRemoteModelOverride({
        source: 'legacy-gateway',
        selection: {
          model: { providerID: 'kilo', modelID: 'kilo-auto' },
        },
      });

      await mgr.createRemoteSession();

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith({
        agent: 'code',
        model: { providerID: 'kilo', modelID: 'kilo-auto' },
      });
    });

    it('falls back to observedModel when override is null', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_cccccccccccccccccccccccccc'));

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      config.store.set(mgr.atoms.observedModel, {
        model: { providerID: 'openai', modelID: 'gpt-4o' },
        variant: 'fast',
      });

      await mgr.createRemoteSession();

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith({
        agent: 'code',
        model: { providerID: 'openai', modelID: 'gpt-4o', variant: 'fast' },
      });
    });

    it('treats empty sessionConfig.mode as absent and uses lastPromptMode', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          mode: null,
        }),
      });
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_dddddddddddddddddddddddddd'));
      mockSession.send.mockResolvedValue({});

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      expect(atomValue<{ mode: string } | null>(config.store, mgr.atoms.sessionConfig)?.mode).toBe(
        ''
      );

      await mgr.send({
        payload: { type: 'prompt', prompt: 'hi', mode: 'debug' },
      });
      await mgr.createRemoteSession();

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith({
        agent: 'debug',
      });
    });

    it('prefers non-empty sessionConfig.mode over lastPromptMode', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          mode: 'architect',
        }),
      });
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_eeeeeeeeeeeeeeeeeeeeeeeeee'));
      mockSession.send.mockResolvedValue({});

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      await mgr.send({
        payload: { type: 'prompt', prompt: 'hi', mode: 'debug' },
      });
      await mgr.createRemoteSession();

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith({
        agent: 'architect',
      });
    });

    it('omits orgId when organizationId is not a uuid', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          organizationId: 'not-a-uuid',
          mode: null,
        }),
      });
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_ffffffffffffffffffffffffff'));

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      await mgr.createRemoteSession();

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith(undefined);
    });

    it('forwards explicit input fields over inheritance', async () => {
      const config = createMockConfig({
        fetchSession: jest.fn().mockResolvedValue({
          ...defaultFetchedSession,
          mode: 'architect',
          organizationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        }),
      });
      const mgr = createSessionManager(config);
      mockSession.createRemoteSession.mockResolvedValue(kiloId('ses_11111111111111111111111111'));

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      await mgr.createRemoteSession({
        agent: 'custom',
        model: { providerID: 'kilo', modelID: 'kilo-auto' },
      });

      expect(mockSession.createRemoteSession).toHaveBeenCalledWith({
        agent: 'custom',
        model: { providerID: 'kilo', modelID: 'kilo-auto' },
        orgId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      });
    });
  });

  describe('clearTranscript', () => {
    it('clears storage, blocks older loads, shows info indicator, leaves question/pending intact', async () => {
      const fetchSnapshotPage = jest.fn().mockResolvedValue({
        kind: 'success',
        info: { id: 'ses-1' },
        messages: [
          {
            info: stubUserMessage({ id: 'msg-clear-1', sessionID: 'ses-1' }),
            parts: [
              stubTextPart({
                id: 'part-1',
                sessionID: 'ses-1',
                messageID: 'msg-clear-1',
                text: 'hello',
              }),
            ],
          },
        ],
        nextCursor: 'cursor-older',
        omittedItemCount: 0,
      });
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      config.store.set(mgr.atoms.question, {
        requestId: 'q-1',
        questions: [{ question: 'Continue?', header: 'q', options: [], multiple: false }],
      });
      config.store.set(
        mgr.atoms.pendingMessages,
        new Map([['msg-p', { status: 'queued' as const }]])
      );
      config.store.set(mgr.atoms.permission, {
        requestId: 'perm-1',
        permission: 'edit',
        patterns: ['*'],
        metadata: {},
        always: [],
      });

      expect(
        atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).length
      ).toBeGreaterThan(0);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

      mgr.clearTranscript();

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);
      expect(
        atomValue<{ type: string; message: string } | null>(config.store, mgr.atoms.statusIndicator)
      ).toEqual(
        expect.objectContaining({
          type: 'info',
          message: 'View cleared — earlier messages are still on this session',
        })
      );
      expect(atomValue(config.store, mgr.atoms.question)).toEqual(
        expect.objectContaining({ requestId: 'q-1' })
      );
      expect(atomValue(config.store, mgr.atoms.permission)).toEqual(
        expect.objectContaining({ requestId: 'perm-1' })
      );
      expect(
        atomValue<ReadonlyMap<string, MessageDeliveryState>>(
          config.store,
          mgr.atoms.pendingMessages
        ).size
      ).toBe(1);
      expect(atomValue<boolean>(config.store, mgr.atoms.canSend)).toBe(true);
      expect(atomValue(config.store, mgr.atoms.isStreaming)).toBe(false);

      fetchSnapshotPage.mockClear();
      await mgr.loadOlderMessages();
      expect(fetchSnapshotPage).not.toHaveBeenCalled();
    });

    it('rehydrates a child whose page was already ready before the clear', async () => {
      const childMessage = createStoredMessage('msg-child-cleared', 'child-cleared', 'assistant');
      const childPart = stubTextPart({
        id: 'part-child-cleared',
        sessionID: 'child-cleared',
        messageID: childMessage.info.id,
        text: 'Child history',
      });
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({
          kiloSessionId: 'child-cleared',
          messages: [{ info: childMessage.info, parts: [childPart] }],
        })
      );
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      const childRows = () =>
        atomValue<(childSessionId: string) => StoredMessage[]>(
          config.store,
          mgr.atoms.childMessages
        );
      const hydrationState = () =>
        atomValue<(childSessionId: string) => { status: string }>(
          config.store,
          mgr.atoms.childSessionHydrationState
        );

      await mgr.switchSession(kiloId('ses-root'));
      await mgr.hydrateChildSession(kiloId('child-cleared'));

      expect(childRows()('child-cleared')).toHaveLength(1);
      expect(hydrationState()('child-cleared')).toEqual(
        expect.objectContaining({ status: 'ready' })
      );

      mgr.clearTranscript();

      // The cleared storage holds no child rows, so the child cannot stay ready:
      // the next open must hydrate instead of trusting a pre-clear page.
      expect(childRows()('child-cleared')).toEqual([]);
      expect(hydrationState()('child-cleared')).toEqual({ status: 'idle' });

      fetchSnapshotPage.mockClear();
      await mgr.hydrateChildSession(kiloId('child-cleared'));

      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);
      expect(fetchSnapshotPage).toHaveBeenCalledWith(kiloId('child-cleared'), {});
      expect(childRows()('child-cleared')).toHaveLength(1);
      expect(hydrationState()('child-cleared')).toEqual(
        expect.objectContaining({ status: 'ready' })
      );
      mgr.destroy();
    });

    it('drops a child page that was in flight when the transcript was cleared', async () => {
      const page = deferred<SessionSnapshotPageOutcome>();
      const childMessage = createStoredMessage('msg-child-inflight', 'child-inflight', 'assistant');
      const fetchSnapshotPage = createPageFetchMock(() => page.promise);
      // The root open's own page read settles first, so the deferred promise
      // belongs to the child hydration alone.
      fetchSnapshotPage.mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-root' }));
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-root'));
      const hydration = mgr.hydrateChildSession(kiloId('child-inflight'));

      mgr.clearTranscript();
      page.resolve(
        makePage({
          kiloSessionId: 'child-inflight',
          messages: [{ info: childMessage.info, parts: [] }],
        })
      );
      await hydration;

      // Replaying the pre-clear page would put rows back into the cleared
      // transcript, so the stale request must land nowhere, not even an error.
      expect(
        atomValue<(childSessionId: string) => StoredMessage[]>(
          config.store,
          mgr.atoms.childMessages
        )('child-inflight')
      ).toEqual([]);
      expect(
        atomValue<(childSessionId: string) => { status: string }>(
          config.store,
          mgr.atoms.childSessionHydrationState
        )('child-inflight')
      ).toEqual({ status: 'idle' });
      mgr.destroy();
    });

    it('empties restored preparation and commit rows and the next written page has none', async () => {
      const attempt: PreparationAttempt = {
        id: 'prep-1',
        triggerMessageId: 'msg-1',
        status: 'completed',
        startedAt: 1,
        completedAt: 2,
        revision: 1,
        steps: [],
      };
      const commit = {
        commitHash: 'a'.repeat(40),
        commitMessage: 'Commit',
        messageId: 'msg-1',
        userMessageId: 'msg-0',
        committedAt: '2026-09-01T10:00:00Z',
        pushStatus: 'pushed',
      } satisfies SessionCommit;
      const cached = new Map<string, CachedSessionSnapshotPage>([
        [
          'ses-1',
          {
            info: { id: 'ses-1' },
            messages: [{ info: stubUserMessage({ id: 'msg-1', sessionID: 'ses-1' }), parts: [] }],
            nextCursor: null,
            omittedItemCount: 0,
            preparationAttempts: [attempt],
            commits: [commit],
          },
        ],
      ]);
      const config = createMockConfig({
        readCachedSnapshotPage: async id => cached.get(id) ?? null,
        writeCachedSnapshotPage: page => cached.set(page.info.id, page),
        fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
      });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      // A cached page supplied both row sets; an empty live list keeps them.
      expect(atomValue<PreparationAttempt[]>(config.store, mgr.atoms.preparationAttempts)).toEqual([
        attempt,
      ]);
      expect(atomValue<SessionCommit[]>(config.store, mgr.atoms.commits)).toEqual([commit]);

      mgr.clearTranscript();

      expect(mockSession.state.clearPreparationAttempts).toHaveBeenCalled();
      expect(atomValue<PreparationAttempt[]>(config.store, mgr.atoms.preparationAttempts)).toEqual(
        []
      );
      expect(atomValue<SessionCommit[]>(config.store, mgr.atoms.commits)).toEqual([]);

      await mgr.switchSession(kiloId('ses-2'));

      expect(cached.get('ses-1')?.preparationAttempts).toEqual([]);
      expect(cached.get('ses-1')?.commits).toEqual([]);
      expect(cached.get('ses-1')?.messages).toEqual([]);
      mgr.destroy();
    });

    it('resets retained history so trimRetainedHistory cannot restore a pre-clear cursor', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (_id, options) => {
        if (!options.cursor) {
          return makePage({
            kiloSessionId: 'ses-1',
            messages: [makePageMessage('init-0', 'ses-1', 'init')],
            nextCursor: 'cursor-A',
          });
        }
        return makePage({
          kiloSessionId: 'ses-1',
          messages: [makePageMessage('old-0', 'ses-1', 'old')],
          nextCursor: null,
        });
      });
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.loadOlderMessages(); // pushes a retained-history stack entry

      mgr.clearTranscript();
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);

      // Re-populate storage above the window so a stale stack entry would trim.
      for (let i = 0; i < 250; i++) {
        latestStorage?.upsertMessage(stubUserMessage({ id: `post-${i}`, sessionID: 'ses-1' }));
      }

      mgr.trimRetainedHistory();

      // The stack was reset by clearTranscript, so no pre-clear cursor is restored.
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
    });

    it('resets the omitted-item accounting so a cleared view reports no omitted history', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id !== 'ses-1') return makePage({ kiloSessionId: id });
        if (!options.cursor) {
          return makePage({
            kiloSessionId: id,
            messages: [makePageMessage('msg-initial', 'ses-1', 'initial')],
            nextCursor: 'cursor-A',
            omittedItemCount: 2,
          });
        }
        return makePage({
          kiloSessionId: id,
          messages: [makePageMessage('msg-older', 'ses-1', 'older')],
          nextCursor: null,
          omittedItemCount: 3,
        });
      });
      const cached = new Map<string, SessionSnapshotPage>();
      const config = createMockConfig({
        fetchSnapshotPage,
        writeCachedSnapshotPage: page => cached.set(page.info.id, page),
        readCachedSnapshotPage: async id => cached.get(id) ?? null,
        fetchSession: async id => ({ ...defaultFetchedSession, kiloSessionId: id }),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.loadOlderMessages();
      expect(atomValue<number>(config.store, mgr.atoms.olderMessagesOmittedItemCount)).toBe(5);

      mgr.clearTranscript();
      expect(atomValue<number>(config.store, mgr.atoms.olderMessagesOmittedItemCount)).toBe(0);

      // Leaving caches the cleared view; a stale count here would repaint the
      // omitted banner on the next open of this session.
      await mgr.switchSession(kiloId('ses-2'));
      expect(cached.get('ses-1')?.omittedItemCount).toBe(0);
      mgr.destroy();
    });

    it('purges all replayed history on reconnect with no post-clear send', async () => {
      // E2E case 4: /clear → kill/reconnect, no send → view stays cleared.
      const fetchSnapshotPage = jest.fn().mockResolvedValue({
        kind: 'success',
        info: { id: 'ses-1' },
        messages: [
          {
            info: stubUserMessage({ id: 'msg_b_view', sessionID: 'ses-1' }),
            parts: [],
          },
        ],
        nextCursor: 'cursor-older',
        omittedItemCount: 0,
      });
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      mgr.clearTranscript();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);

      // Real reconnect order: session.created (empty survivors) → snapshot → onReplayComplete.
      mockSessionCallbacks.onSessionCreated?.({ id: 'ses-1' });
      latestStorage?.upsertMessage(
        stubUserMessage({ id: 'msg_a_never_loaded', sessionID: 'ses-1' })
      );
      latestStorage?.upsertMessage(stubUserMessage({ id: 'msg_b_view', sessionID: 'ses-1' }));
      latestStorage?.upsertMessage(
        stubUserMessage({ id: 'msg_c_only_in_snapshot', sessionID: 'ses-1' })
      );
      mockSessionCallbacks.onReplayComplete?.();

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);

      // Older-page loads stay blocked while the marker is set.
      fetchSnapshotPage.mockClear();
      await mgr.loadOlderMessages();
      expect(fetchSnapshotPage).not.toHaveBeenCalled();
    });

    it('keeps live post-clear turns that landed before reconnect replay', async () => {
      // No successful send() yet (marker still set) but a live turn is already
      // in local storage when replay starts — that id is a survivor.
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mgr.clearTranscript();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);

      latestStorage?.upsertMessage(stubUserMessage({ id: 'msg_post_live', sessionID: 'ses-1' }));
      mockSessionCallbacks.onSessionCreated?.({ id: 'ses-1' });
      latestStorage?.upsertMessage(stubUserMessage({ id: 'msg_pre_history', sessionID: 'ses-1' }));
      mockSessionCallbacks.onReplayComplete?.();

      expect(
        atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).map(m => m.info.id)
      ).toEqual(['msg_post_live']);
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);
    });

    it('resets marker on first successful send so reconnect keeps full history', async () => {
      // /clear → send → reconnect: marker cleared; full snapshot (incl. pre-clear) stays.
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mgr.clearTranscript();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);

      mockSession.send.mockResolvedValue(undefined);
      await mgr.send({
        payload: { type: 'prompt', prompt: 'after clear', mode: 'code' },
      });
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(false);

      mockSessionCallbacks.onSessionCreated?.({ id: 'ses-1' });
      latestStorage?.upsertMessage(stubUserMessage({ id: 'msg_pre_clear', sessionID: 'ses-1' }));
      latestStorage?.upsertMessage(stubUserMessage({ id: 'msg_post_clear', sessionID: 'ses-1' }));
      mockSessionCallbacks.onReplayComplete?.();

      // The successful send left its optimistic row, stamped with the device
      // clock, so it is the newest row and closes the transcript. The replayed
      // pre- and post-clear rows share the stored epoch time and keep id order.
      const ids = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).map(
        m => m.info.id
      );
      expect(ids).toHaveLength(3);
      expect(ids.slice(0, 2)).toEqual(['msg_post_clear', 'msg_pre_clear']);
      expect(ids[2]).toMatch(/^msg_[0-9a-f]{12}/);
    });

    it('re-sets marker on a second /clear after send so reconnect purges again', async () => {
      // /clear → send → /clear → reconnect: second clear re-arms purge.
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mgr.clearTranscript();
      mockSession.send.mockResolvedValue(undefined);
      await mgr.send({
        payload: { type: 'prompt', prompt: 'between clears', mode: 'code' },
      });
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(false);

      mgr.clearTranscript();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);

      mockSessionCallbacks.onSessionCreated?.({ id: 'ses-1' });
      latestStorage?.upsertMessage(stubUserMessage({ id: 'msg_pre', sessionID: 'ses-1' }));
      latestStorage?.upsertMessage(stubUserMessage({ id: 'msg_mid', sessionID: 'ses-1' }));
      mockSessionCallbacks.onReplayComplete?.();

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);
    });

    it('does not reset marker when send fails', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mgr.clearTranscript();
      mockSession.send.mockRejectedValue(new Error('offline'));
      await mgr.send({
        payload: { type: 'prompt', prompt: 'will fail', mode: 'code' },
      });
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);
    });

    it('clears the marker on switchSession so history can reload', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mgr.clearTranscript();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);

      await mgr.switchSession(kiloId('ses-2'));
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(false);
    });

    it('clears the marker on destroy', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mgr.clearTranscript();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);

      mgr.destroy();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(false);
    });

    it('intercepts /clear command for remote sessions without hitting the transport', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.send.mockClear();

      const ok = await mgr.send({
        payload: { type: 'command', command: 'clear', arguments: '' },
      });

      expect(ok).toBe(true);
      expect(mockSession.send).not.toHaveBeenCalled();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(true);
    });

    it('does not intercept /clear for cloud-agent sessions', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      // default resolution is cloud-agent
      mockSession.send.mockResolvedValue({});

      await mgr.send({
        payload: { type: 'command', command: 'clear', arguments: '' },
      });

      expect(mockSession.send).toHaveBeenCalled();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(false);
    });

    it('does not intercept /clear with non-empty arguments', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.send.mockResolvedValue({});

      await mgr.send({
        payload: { type: 'command', command: 'clear', arguments: 'extra' },
      });

      expect(mockSession.send).toHaveBeenCalled();
      expect(atomValue<boolean>(config.store, mgr.atoms.transcriptCleared)).toBe(false);
    });

    it('resets isLoadingOlderMessages when /clear races an in-flight older-page fetch', async () => {
      let resolvePage: (value: SessionSnapshotPageOutcome) => void = () => undefined;
      const slowPage = new Promise<SessionSnapshotPageOutcome>(resolve => {
        resolvePage = resolve;
      });

      const fetchSnapshotPage = jest.fn() as jest.MockedFunction<
        NonNullable<SessionManagerConfig['fetchSnapshotPage']>
      >;
      fetchSnapshotPage
        .mockResolvedValueOnce({
          kind: 'success',
          info: { id: 'ses-1' },
          messages: [],
          nextCursor: 'cursor-older',
          omittedItemCount: 0,
        })
        .mockReturnValueOnce(slowPage);

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

      const loading = mgr.loadOlderMessages();
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(true);

      mgr.clearTranscript();
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);

      // Late resolution must not re-stick the loading flag (generation guard).
      resolvePage({
        kind: 'success',
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      });
      await loading;

      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toEqual([]);
    });

    it('clears a prior olderMessagesError so the banner does not outlive /clear', async () => {
      const fetchSnapshotPage = jest.fn() as jest.MockedFunction<
        NonNullable<SessionManagerConfig['fetchSnapshotPage']>
      >;
      fetchSnapshotPage
        .mockResolvedValueOnce({
          kind: 'success',
          info: { id: 'ses-1' },
          messages: [],
          nextCursor: 'cursor-older',
          omittedItemCount: 0,
        })
        .mockResolvedValueOnce({ kind: 'retryable_failure' as const });

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      await mgr.loadOlderMessages();
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toEqual({
        kind: 'retryable',
      });

      mgr.clearTranscript();

      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toBeNull();
      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
    });
  });

  describe('exitRemoteSession', () => {
    it('forwards only for the active remote session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      await expect(mgr.exitRemoteSession()).resolves.toBeUndefined();
      expect(mockSession.exitRemoteSession).toHaveBeenCalledTimes(1);
    });

    it('rejects before forwarding when there is no active session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await expect(mgr.exitRemoteSession()).rejects.toMatchObject({
        message: REMOTE_SESSION_EXIT_NOT_SUPPORTED,
      });
      expect(mockSession.exitRemoteSession).not.toHaveBeenCalled();
    });

    it('rejects before forwarding for a non-remote session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      await expect(mgr.exitRemoteSession()).rejects.toMatchObject({
        message: REMOTE_SESSION_EXIT_NOT_SUPPORTED,
      });
      expect(mockSession.exitRemoteSession).not.toHaveBeenCalled();
    });

    it('propagates the session unsupported error when transport capability is absent', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.exitRemoteSession.mockRejectedValue(new Error(REMOTE_SESSION_EXIT_NOT_SUPPORTED));

      await expect(mgr.exitRemoteSession()).rejects.toMatchObject({
        message: REMOTE_SESSION_EXIT_NOT_SUPPORTED,
      });
    });
  });

  describe('retryRemoteCommands', () => {
    it('delegates to the active session when a remote session is resolved', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mgr.retryRemoteCommands();
      expect(mockSession.retryRemoteCommands).toHaveBeenCalledTimes(1);
    });

    it('is a no-op when there is no active session', () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      expect(() => mgr.retryRemoteCommands()).not.toThrow();
      expect(mockSession.retryRemoteCommands).not.toHaveBeenCalled();
    });
  });

  describe('remote command state atom', () => {
    it('starts empty after resolving to a remote session', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      expect(atomValue(config.store, mgr.atoms.remoteCommandState)).toEqual({
        ownerConnectionId: null,
        refresh: 'idle',
        commands: [],
      });
    });

    it('updates when the remote command state callback fires', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const nextState: RemoteCommandState = {
        ownerConnectionId: 'owner',
        refresh: 'idle',
        commands: [{ name: 'review', description: 'Review changes', hints: [] }],
      };
      mockSessionCallbacks.onRemoteCommandStateChange?.(nextState);
      expect(atomValue(config.store, mgr.atoms.remoteCommandState)).toEqual(nextState);
    });
  });

  describe('switchSession remote command state clearing', () => {
    it('clears availableCommands and remoteCommandState before the new fetch resolves', async () => {
      let resolveFetch: (val: FetchedSessionData) => void;
      const slowFetch = new Promise<FetchedSessionData>(resolve => {
        resolveFetch = resolve;
      });
      const config = createMockConfig({
        fetchSession: jest
          .fn()
          .mockResolvedValueOnce(defaultFetchedSession)
          .mockReturnValueOnce(slowFetch),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteCommandStateChange?.({
        ownerConnectionId: 'owner-a',
        refresh: 'idle',
        commands: [{ name: 'review', hints: [] }],
      });
      mockSessionCallbacks.onEvent?.({
        type: 'commands.available',
        commands: [{ name: 'review', hints: [] }],
      });
      expect(atomValue(config.store, mgr.atoms.remoteCommandState)).toEqual(
        expect.objectContaining({
          ownerConnectionId: 'owner-a',
          commands: [{ name: 'review', hints: [] }],
        })
      );
      expect(atomValue(config.store, mgr.atoms.availableCommands)).toHaveLength(1);

      const switchPromise = mgr.switchSession(kiloId('ses-2'));
      expect(atomValue(config.store, mgr.atoms.remoteCommandState)).toEqual({
        ownerConnectionId: null,
        refresh: 'idle',
        commands: [],
      });
      expect(atomValue(config.store, mgr.atoms.availableCommands)).toHaveLength(0);

      resolveFetch!(defaultFetchedSession);
      await switchPromise;
    });
  });

  describe('generation gating for remote command callbacks', () => {
    it('ignores late callbacks from a previous session after a new switch begins', async () => {
      let resolveFetch: (val: FetchedSessionData) => void;
      const slowFetch = new Promise<FetchedSessionData>(resolve => {
        resolveFetch = resolve;
      });
      const config = createMockConfig({
        fetchSession: jest
          .fn()
          .mockResolvedValueOnce(defaultFetchedSession)
          .mockReturnValueOnce(slowFetch),
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      const firstCallbacks = { ...mockSessionCallbacks };
      firstCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      firstCallbacks.onRemoteCommandStateChange?.({
        ownerConnectionId: 'owner-a',
        refresh: 'idle',
        commands: [{ name: 'review', hints: [] }],
      });
      firstCallbacks.onEvent?.({
        type: 'commands.available',
        commands: [{ name: 'review', hints: [] }],
      });

      const switchPromise = mgr.switchSession(kiloId('ses-2'));
      firstCallbacks.onRemoteCommandStateChange?.({
        ownerConnectionId: 'stale-owner',
        refresh: 'idle',
        commands: [{ name: 'stale', hints: [] }],
      });
      firstCallbacks.onEvent?.({
        type: 'commands.available',
        commands: [{ name: 'stale', hints: [] }],
      });
      expect(atomValue(config.store, mgr.atoms.remoteCommandState)).toEqual({
        ownerConnectionId: null,
        refresh: 'idle',
        commands: [],
      });
      expect(atomValue(config.store, mgr.atoms.availableCommands)).toHaveLength(0);

      resolveFetch!(defaultFetchedSession);
      await switchPromise;

      // New session callbacks can still update state.
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-2') });
      mockSessionCallbacks.onRemoteCommandStateChange?.({
        ownerConnectionId: 'owner-b',
        refresh: 'idle',
        commands: [{ name: 'new', hints: [] }],
      });
      expect(atomValue(config.store, mgr.atoms.remoteCommandState)).toEqual({
        ownerConnectionId: 'owner-b',
        refresh: 'idle',
        commands: [{ name: 'new', hints: [] }],
      });
    });
  });

  describe('superseded open callbacks', () => {
    it('drops every callback of a retired open once another session is active', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const retired = { ...mockSessionCallbacks };

      await mgr.switchSession(kiloId('ses-2'));
      if (!latestStorage) throw new Error('expected session storage');
      latestStorage.upsertMessage(createStoredMessage('msg-ses-2', 'ses-2', 'assistant').info);

      const observed = () => ({
        messageIds: atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).map(
          row => row.info.id
        ),
        error: atomValue<string | null>(config.store, mgr.atoms.error),
        isLoading: atomValue<boolean>(config.store, mgr.atoms.isLoading),
        sessionType: atomValue<string | null>(config.store, mgr.atoms.sessionType),
        observedModel: atomValue(config.store, mgr.atoms.observedModel),
        pendingQuestions: atomValue<readonly unknown[]>(config.store, mgr.atoms.pendingQuestions),
        pendingPermissions: atomValue<readonly unknown[]>(
          config.store,
          mgr.atoms.pendingPermissions
        ),
        activeSuggestion: atomValue(config.store, mgr.atoms.activeSuggestion),
        childError: atomValue<(childSessionId: string) => string | null>(
          config.store,
          mgr.atoms.childSessionError
        )('child-retired'),
      });
      const before = observed();
      // eslint-disable-next-line no-console
      console.log('DEBUG', JSON.stringify({ storageRows: latestStorage.getMessageIds(), before }));
      expect(before.messageIds).toEqual(['msg-ses-2']);

      retired.onSessionCreated?.({ id: 'ses-retired-root' });
      retired.onSessionUpdated?.({
        id: 'ses-retired-root',
        model: { providerID: 'retired', id: 'retired-model' },
      });
      retired.onError?.('Connection to agent lost');
      retired.onMessageFailed?.('msg-retired', {
        status: 'failed',
        error: 'retired failure',
        reason: 'exhausted',
      });
      retired.onChildSessionError?.('child-retired', 'Retired child failed');
      retired.onQuestionAsked?.('req-retired', [
        { question: 'Retired question?', header: 'q', options: [] },
      ]);
      retired.onPermissionAsked?.('perm-retired', 'write', ['*.ts'], {}, []);
      retired.onSuggestionAsked?.('sug-retired', 'Retired suggestion', []);
      retired.onResolved?.({ type: 'read-only', kiloSessionId: kiloId('ses-1') });

      // A retired root id would filter the active transcript away, and its
      // error, model, type and pending cards would land on the wrong session.
      expect(observed()).toEqual(before);

      // The live open is still wired: the fence silences retired opens only.
      mockSessionCallbacks.onError?.('Connection to agent lost');
      expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe(
        'Connection to agent lost'
      );
      mgr.destroy();
    });
  });

  describe('destroy', () => {
    it('clears remote command state and availableCommands and ignores late callbacks', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      const firstCallbacks = { ...mockSessionCallbacks };
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onRemoteCommandStateChange?.({
        ownerConnectionId: 'owner-a',
        refresh: 'idle',
        commands: [{ name: 'review', hints: [] }],
      });
      mockSessionCallbacks.onEvent?.({
        type: 'commands.available',
        commands: [{ name: 'review', hints: [] }],
      });
      expect(
        atomValue<RemoteCommandState>(config.store, mgr.atoms.remoteCommandState).commands
      ).toHaveLength(1);
      expect(atomValue(config.store, mgr.atoms.availableCommands)).toHaveLength(1);

      mgr.destroy();
      expect(atomValue(config.store, mgr.atoms.remoteCommandState)).toEqual({
        ownerConnectionId: null,
        refresh: 'idle',
        commands: [],
      });
      expect(atomValue(config.store, mgr.atoms.availableCommands)).toHaveLength(0);

      firstCallbacks.onRemoteCommandStateChange?.({
        ownerConnectionId: 'stale',
        refresh: 'idle',
        commands: [{ name: 'stale', hints: [] }],
      });
      firstCallbacks.onEvent?.({
        type: 'commands.available',
        commands: [{ name: 'stale', hints: [] }],
      });
      expect(atomValue(config.store, mgr.atoms.remoteCommandState)).toEqual({
        ownerConnectionId: null,
        refresh: 'idle',
        commands: [],
      });
      expect(atomValue(config.store, mgr.atoms.availableCommands)).toHaveLength(0);
    });
  });

  describe('clearAllAtoms', () => {
    it('resets session atoms without touching unrelated store atoms', () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);
      const externalAtom = atom(42);
      config.store.set(externalAtom, 99);
      config.store.set(mgr.atoms.chatUI, { shouldAutoScroll: false });

      mgr.destroy();

      expect(atomValue(config.store, externalAtom)).toBe(99);
      expect(atomValue(config.store, mgr.atoms.chatUI)).toEqual({ shouldAutoScroll: true });
    });
  });

  describe('delivery failure status indicator', () => {
    it('interrupted message leaves terminal status to service state', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      mockSessionCallbacks.onMessageFailed?.('m1', {
        status: 'failed',
        error: 'Pending queued message interrupted by user',
        reason: 'interrupted',
      });

      const indicator = atomValue<{ type: string; message: string } | null>(
        config.store,
        mgr.atoms.statusIndicator
      );
      expect(indicator).toBeNull();
    });

    it('execution failure does not overwrite the indicator', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));

      const before = atomValue<unknown>(config.store, mgr.atoms.statusIndicator);

      mockSessionCallbacks.onMessageFailed?.('m1', {
        status: 'failed',
        error: 'boom',
        reason: 'execution',
      });

      expect(atomValue<unknown>(config.store, mgr.atoms.statusIndicator)).toBe(before);
    });
  });
});

describe('formatError', () => {
  it('handles Error instances with ECONNREFUSED', () => {
    expect(formatError(new Error('ECONNREFUSED'))).toBe(
      'Connection lost. Please retry in a moment.'
    );
  });

  it('handles Error instances with fetch failed', () => {
    expect(formatError(new Error('fetch failed: network error'))).toBe(
      'Connection lost. Please retry in a moment.'
    );
  });

  it('handles generic Error instances', () => {
    expect(formatError(new Error('something else'))).toBe(
      'Connection failed. Please retry in a moment.'
    );
  });

  it('handles tRPC-like errors with PAYMENT_REQUIRED code', () => {
    expect(formatError({ data: { code: 'PAYMENT_REQUIRED' } })).toBe(
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.'
    );
  });

  it('handles tRPC-like errors with 402 httpStatus', () => {
    expect(formatError({ data: { httpStatus: 402 } })).toBe(
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.'
    );
  });

  it('handles UNAUTHORIZED code', () => {
    expect(formatError({ data: { code: 'UNAUTHORIZED' } })).toBe(
      'You are not authorized to use the Cloud Agent.'
    );
  });

  it('handles FORBIDDEN code', () => {
    expect(formatError({ data: { code: 'FORBIDDEN' } })).toBe(
      'You are not authorized to use the Cloud Agent.'
    );
  });

  it('handles NOT_FOUND code', () => {
    expect(formatError({ data: { code: 'NOT_FOUND' } })).toBe(
      'Service is unavailable right now. Please try again.'
    );
  });

  it('handles CONFLICT code', () => {
    expect(formatError({ data: { code: 'CONFLICT' } })).toBe(
      'Previous task is still finishing up. Please wait a moment.'
    );
  });

  it('handles 409 httpStatus', () => {
    expect(formatError({ data: { httpStatus: 409 } })).toBe(
      'Previous task is still finishing up. Please wait a moment.'
    );
  });

  it('handles shape-nested codes (alternative tRPC format)', () => {
    expect(formatError({ data: {}, shape: { code: 'PAYMENT_REQUIRED' } })).toBe(
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.'
    );
  });

  it('handles TRPCClientError with numeric shape.code (JSON-RPC code from tRPC v11)', () => {
    const err = Object.assign(new Error('Insufficient credits'), {
      data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 },
      shape: {
        message: 'Insufficient credits',
        code: -32000,
        data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 },
      },
    });
    expect(formatError(err)).toBe(
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.'
    );
  });

  it('handles unknown object errors with data property', () => {
    expect(formatError({ data: { code: 'SOME_UNKNOWN_CODE' } })).toBe(
      'Something went wrong. Please retry in a moment.'
    );
  });

  it('handles SERVICE_UNAVAILABLE code', () => {
    expect(formatError({ data: { code: 'SERVICE_UNAVAILABLE' } })).toBe(
      'Service is temporarily unavailable. Please retry in a moment.'
    );
  });

  it('handles 503 httpStatus', () => {
    expect(formatError({ data: { httpStatus: 503 } })).toBe(
      'Service is temporarily unavailable. Please retry in a moment.'
    );
  });

  it('handles TRPCClientError-shaped Error instance with CONFLICT code', () => {
    const err = Object.assign(new Error('Execution exc_123 is in progress'), {
      data: { code: 'CONFLICT', httpStatus: 409 },
    });
    expect(formatError(err)).toBe('Previous task is still finishing up. Please wait a moment.');
  });

  it('handles TRPCClientError-shaped Error instance with 402 httpStatus', () => {
    const err = Object.assign(new Error('Payment required'), {
      data: { httpStatus: 402 },
    });
    expect(formatError(err)).toBe(
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.'
    );
  });

  it('handles TRPCClientError-shaped Error instance with SERVICE_UNAVAILABLE', () => {
    const err = Object.assign(new Error('upstream handshake failed'), {
      data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
    });
    expect(formatError(err)).toBe('Service is temporarily unavailable. Please retry in a moment.');
  });

  it('explains how to recover when the selected model is unavailable', () => {
    const err = Object.assign(
      new Error('SELECTED MODEL IS NOT AVAILABLE FOR THIS CLOUD AGENT SESSION'),
      {
        data: { code: 'BAD_REQUEST', httpStatus: 400 },
      }
    );
    expect(formatError(err)).toBe(
      'Selected model is unavailable for Cloud Agent. Choose another available model or select a different agent, then try again.'
    );
  });

  it('handles wrapped unavailable-model errors', () => {
    const err = new Error(
      'prepareSession failed (400): {"error":{"message":"Selected model is not available for this cloud agent session"}}'
    );
    expect(formatError(err)).toBe(
      'Selected model is unavailable for Cloud Agent. Choose another available model or select a different agent, then try again.'
    );
  });

  it('keeps unrelated BAD_REQUEST errors generic', () => {
    const err = Object.assign(new Error('Some unrelated validation failure'), {
      data: { code: 'BAD_REQUEST', httpStatus: 400 },
    });
    expect(formatError(err)).toBe('Something went wrong. Please retry in a moment.');
  });

  it('handles TRPCClientError-shaped Error instance with unmapped code', () => {
    const err = Object.assign(new Error('boom'), {
      data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
    });
    expect(formatError(err)).toBe('Something went wrong. Please retry in a moment.');
  });

  it('handles unknown errors', () => {
    expect(formatError('just a string')).toBe('Something went wrong. Please retry in a moment.');
    expect(formatError(null)).toBe('Something went wrong. Please retry in a moment.');
    expect(formatError(42)).toBe('Something went wrong. Please retry in a moment.');
  });
});

describe('cliModelLabel', () => {
  it.each([
    [null, 'CLI default'],
    [{ model: 'claude-3-5-sonnet', providerID: null }, 'CLI model — claude-3-5-sonnet'],
    [
      { model: 'claude-3-5-sonnet', providerID: 'anthropic' },
      'CLI model — anthropic/claude-3-5-sonnet',
    ],
  ])('formats %p as %s', (config, expected) => {
    expect(cliModelLabel(config)).toBe(expected);
  });
});

describe('isReadOnly during connecting phase', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockSession.connect.mockClear();
    mockSession.disconnect.mockClear();
    mockSession.destroy.mockClear();
    mockSession.send.mockClear();
    mockSession.interrupt.mockClear();
    mockSession.respondToPermission.mockClear();
    mockSession.canSend = true;
    mockSession.canInterrupt = true;
    mockSession.state.subscribe.mockImplementation(callback => {
      callback();
      return () => {};
    });
    mockSession.storage = latestStorage;
    latestStorage = null;
    mockSessionCallbacks.onSessionCreated = undefined;
    mockSessionCallbacks.onSessionUpdated = undefined;
    mockSessionCallbacks.onQuestionAsked = undefined;
    mockSessionCallbacks.onQuestionResolved = undefined;
    mockSessionCallbacks.onPermissionAsked = undefined;
    mockSessionCallbacks.onPermissionResolved = undefined;
    mockSessionCallbacks.onResolved = undefined;
  });

  it('does not flash isReadOnly=true when subscriber fires during connecting with canSend=false', async () => {
    // Simulate the real behavior: when the session is first created, the
    // transport hasn't been resolved yet so canSend is false, and the
    // initial activity is 'connecting'. The state subscriber fires during
    // connect(), and without the guard this would set isReadOnly=true,
    // causing a brief "read-only session" flash in the UI.
    const subscriberCallbackRef: { current: (() => void) | null } = { current: null };

    mockSession.canSend = false;
    mockSession.state.getActivity.mockReturnValue({ type: 'connecting' as const });

    mockSession.state.subscribe.mockImplementation((callback: () => void) => {
      subscriberCallbackRef.current = callback;
      callback();
      return () => {};
    });

    mockSession.connect.mockImplementation(() => {
      subscriberCallbackRef.current?.();
    });

    const config = createMockConfig();
    const mgr = createSessionManager(config);
    await mgr.switchSession(kiloId('ses-1'));

    expect(atomValue<boolean>(config.store, mgr.atoms.isReadOnly)).toBe(false);

    mockSession.canSend = true;
    mockSession.state.getActivity.mockReturnValue({ type: 'idle' as const });
    subscriberCallbackRef.current?.();

    expect(atomValue<boolean>(config.store, mgr.atoms.isReadOnly)).toBe(false);
  });

  it('sets isReadOnly=true for genuinely read-only sessions after connecting', async () => {
    // For read-only sessions (e.g. historical CLI sessions), after the
    // transport resolves the activity transitions past 'connecting' but
    // canSend remains false. isReadOnly should correctly become true.
    const subscriberCallbackRef: { current: (() => void) | null } = { current: null };

    mockSession.canSend = false;
    mockSession.state.getActivity.mockReturnValue({ type: 'connecting' as const });

    mockSession.state.subscribe.mockImplementation((callback: () => void) => {
      subscriberCallbackRef.current = callback;
      callback();
      return () => {};
    });

    mockSession.connect.mockImplementation(() => {
      subscriberCallbackRef.current?.();
    });

    const config = createMockConfig();
    const mgr = createSessionManager(config);
    await mgr.switchSession(kiloId('ses-1'));

    // Still connecting — isReadOnly should be false
    expect(atomValue<boolean>(config.store, mgr.atoms.isReadOnly)).toBe(false);

    // Transport resolves but canSend stays false (read-only session)
    mockSessionCallbacks.onResolved?.({ type: 'read-only', kiloSessionId: kiloId('ses-1') });
    mockSession.state.getActivity.mockReturnValue({ type: 'idle' as const });
    subscriberCallbackRef.current?.();

    expect(atomValue<boolean>(config.store, mgr.atoms.isReadOnly)).toBe(true);
  });
});

type SessionSnapshotPageFetch = NonNullable<SessionManagerConfig['fetchSnapshotPage']>;

function makePageMessage(
  id: string,
  sessionID: string,
  text: string
): SessionSnapshotPage['messages'][number] {
  return {
    info: stubUserMessage({ id, sessionID }),
    parts: [stubTextPart({ id: `${id}-text`, sessionID, messageID: id, text })],
  };
}

function makePage(
  options: {
    kiloSessionId?: string;
    messages?: SessionSnapshotPage['messages'];
    nextCursor?: string | null;
    omittedItemCount?: number;
  } = {}
): SessionSnapshotPageOutcome {
  return {
    kind: 'success',
    info: { id: options.kiloSessionId ?? 'ses-1' },
    messages: options.messages ?? [],
    nextCursor: options.nextCursor ?? null,
    omittedItemCount: options.omittedItemCount ?? 0,
  };
}

function createPageFetchMock(
  impl: SessionSnapshotPageFetch
): jest.MockedFunction<SessionSnapshotPageFetch> {
  return jest.fn(impl) as jest.MockedFunction<SessionSnapshotPageFetch>;
}

describe('createSessionManager — paginated initial snapshot + loadOlderMessages', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockSession.connect.mockClear();
    mockSession.disconnect.mockClear();
    mockSession.destroy.mockClear();
    mockSession.send.mockClear();
    mockSession.interrupt.mockClear();
    mockSession.respondToPermission.mockClear();
    mockSession.canSend = true;
    mockSession.canInterrupt = true;
    mockSession.state.subscribe.mockImplementation(callback => {
      callback();
      return () => {};
    });
    mockSession.state.getStatus.mockReturnValue({ type: 'idle' });
    mockSession.state.getCloudStatus.mockReturnValue(null);
    mockSession.state.getPendingMessages.mockReturnValue(new Map());
    mockSession.storage = latestStorage;
    latestStorage = null;
    mockSessionCallbacks.onSessionCreated = undefined;
    mockSessionCallbacks.onSessionUpdated = undefined;
    mockSessionCallbacks.onQuestionAsked = undefined;
    mockSessionCallbacks.onQuestionResolved = undefined;
    mockSessionCallbacks.onPermissionAsked = undefined;
    mockSessionCallbacks.onPermissionResolved = undefined;
    mockSessionCallbacks.onResolved = undefined;
  });

  it('repairs a persisted skewed turn on reopen and preserves opaque pagination cursors', async () => {
    const reply = createStoredAssistantMessage('a-reply', 'ses-1', {
      parentID: 'z-prompt',
      time: { created: 1, completed: 2 },
    });
    const prompt = makePageMessage('z-prompt', 'ses-1', 'Phone-clock prompt');
    const fetchSnapshotPage = createPageFetchMock(async (_id, options) =>
      options.cursor
        ? makePage({
            messages: [makePageMessage('0-older', 'ses-1', 'Older history')],
            nextCursor: null,
          })
        : makePage({ messages: [reply, prompt], nextCursor: 'opaque-id-cursor' })
    );
    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);
    await mgr.switchSession(kiloId('ses-1'));
    expect(config.store.get(mgr.atoms.messagesList).map(row => row.info.id)).toEqual([
      'z-prompt',
      'a-reply',
    ]);
    await mgr.loadOlderMessages();
    expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'opaque-id-cursor' });
    expect(config.store.get(mgr.atoms.messagesList).map(row => row.info.id)).toEqual([
      '0-older',
      'z-prompt',
      'a-reply',
    ]);
    await mgr.switchSession(kiloId('ses-other'));
    await mgr.switchSession(kiloId('ses-1'));
    const reopened = config.store.get(mgr.atoms.messagesList).map(row => row.info.id);
    expect(reopened).toContain('a-reply');
    expect(reopened.indexOf('z-prompt')).toBeLessThan(reopened.indexOf('a-reply'));
    mgr.destroy();
  });

  it('orders a stored transcript by creation time and keeps an older page above the loaded rows', async () => {
    // A stored session whose ids descend while the clock rises. The store keeps
    // ids in id order, so the transcript used to read newest-first.
    const row = (id: string, text: string, created: number) => ({
      info: stubUserMessage({
        id,
        sessionID: 'ses-1',
        time: { created },
        agent: 'build',
        model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
      }),
      parts: [stubTextPart({ id: `${id}-text`, sessionID: 'ses-1', messageID: id, text })],
    });
    const fetchSnapshotPage = createPageFetchMock(async (_id, options) =>
      options.cursor
        ? makePage({
            messages: [row('msg_z_old', 'Older prompt', 10), row('msg_a_old', 'Older reply', 20)],
            nextCursor: null,
          })
        : makePage({
            messages: [row('msg_z_new', 'Newest prompt', 30), row('msg_a_new', 'Newest reply', 40)],
            nextCursor: 'opaque-older',
          })
    );
    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);
    await mgr.switchSession(kiloId('ses-1'));
    expect(config.store.get(mgr.atoms.messagesList).map(entry => entry.info.id)).toEqual([
      'msg_z_new',
      'msg_a_new',
    ]);
    await mgr.loadOlderMessages();
    expect(config.store.get(mgr.atoms.messagesList).map(entry => entry.info.id)).toEqual([
      'msg_z_old',
      'msg_a_old',
      'msg_z_new',
      'msg_a_new',
    ]);
    mgr.destroy();
  });

  it('loads the initial bounded page on switchSession and stores the cursor', async () => {
    const fetchSnapshotPage = createPageFetchMock(async () =>
      makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A', omittedItemCount: 2 })
    );

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));

    expect(fetchSnapshotPage).toHaveBeenCalledWith('ses-1', {});
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
    expect(atomValue<number>(config.store, mgr.atoms.olderMessagesOmittedItemCount)).toBe(2);
  });

  it('does not set hasOlderMessages when the initial page has no cursor', async () => {
    const fetchSnapshotPage = createPageFetchMock(async () =>
      makePage({ kiloSessionId: 'ses-1', nextCursor: null })
    );

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));

    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
  });

  it('loadOlderMessages fetches the next page with the stored cursor and merges messages', async () => {
    const callArgs: Array<{ cursor?: string }> = [];
    const fetchSnapshotPage = createPageFetchMock(async (_id, options) => {
      callArgs.push({ ...options });
      if (!options.cursor) {
        return makePage({
          kiloSessionId: 'ses-1',
          messages: [makePageMessage('msg-2', 'ses-1', 'newer')],
          nextCursor: 'cursor-A',
        });
      }
      if (options.cursor === 'cursor-A') {
        return makePage({
          kiloSessionId: 'ses-1',
          messages: [makePageMessage('msg-1', 'ses-1', 'older')],
          nextCursor: null,
          omittedItemCount: 3,
        });
      }
      return makePage({ kiloSessionId: 'ses-1' });
    });

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

    await mgr.loadOlderMessages();
    expect(callArgs).toEqual([{}, { cursor: 'cursor-A' }]);
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
    expect(atomValue<number>(config.store, mgr.atoms.olderMessagesOmittedItemCount)).toBe(3);
    expect(
      atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
    ).toBeNull();

    const messages = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
    expect(messages.map(m => m.info.id)).toEqual(['msg-1', 'msg-2']);
  });

  it('loadOlderMessages is a no-op when there is no cursor', async () => {
    const fetchSnapshotPage = createPageFetchMock(async () =>
      makePage({ kiloSessionId: 'ses-1', nextCursor: null })
    );

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    await mgr.loadOlderMessages();

    // Only the initial call
    expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent loadOlderMessages calls', async () => {
    let resolvePage: (value: SessionSnapshotPageOutcome) => void = () => undefined;
    const slowPage = new Promise<SessionSnapshotPageOutcome>(resolve => {
      resolvePage = resolve;
    });

    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }))
      .mockReturnValueOnce(slowPage);

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));

    const first = mgr.loadOlderMessages();
    const second = mgr.loadOlderMessages();

    resolvePage(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-B' }));

    await Promise.all([first, second]);

    expect(fetchSnapshotPage.mock.calls).toHaveLength(2);
  });

  it('does not run loadOlderMessages again after a switchSession', async () => {
    // Set up the slow promise and the one-time mocks in the order the
    // session-manager will consume them: initial → older load → next initial.
    let resolvePage: (value: SessionSnapshotPageOutcome) => void = () => undefined;
    const slowPage = new Promise<SessionSnapshotPageOutcome>(resolve => {
      resolvePage = resolve;
    });
    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }))
      .mockReturnValueOnce(slowPage)
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-2', nextCursor: null }))
      .mockResolvedValue(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }));

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));

    const older = mgr.loadOlderMessages();
    const switching = mgr.switchSession(kiloId('ses-2'));
    resolvePage(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-B' }));
    await Promise.all([older, switching]);

    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
  });

  it('surfaces retryable_failure on initial load via the standard error atom', async () => {
    const fetchSnapshotPage = createPageFetchMock(async () => ({
      kind: 'retryable_failure' as const,
    }));

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));

    expect(atomValue<string | null>(config.store, mgr.atoms.error)).not.toBeNull();
    expect(
      atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
    ).toBeNull();
  });

  it('stores the typed history failure kind beside the error atom on initial load', async () => {
    const fetchSnapshotPage = createPageFetchMock(async () => ({
      kind: 'too_large' as const,
    }));

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));

    expect(
      atomValue<SnapshotHistoryFailure | null>(config.store, mgr.atoms.failedHistoryKind)
    ).toEqual({ kind: 'too_large' });
    expect(atomValue<string | null>(config.store, mgr.atoms.error)).not.toBeNull();
  });

  it('clears failedHistoryKind alongside the error atom via clearError', async () => {
    const fetchSnapshotPage = createPageFetchMock(async () => ({
      kind: 'too_large' as const,
    }));

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    expect(
      atomValue<SnapshotHistoryFailure | null>(config.store, mgr.atoms.failedHistoryKind)
    ).toEqual({ kind: 'too_large' });

    mgr.clearError();

    expect(
      atomValue<SnapshotHistoryFailure | null>(config.store, mgr.atoms.failedHistoryKind)
    ).toBeNull();
    expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBeNull();
  });

  it('passes no history failure kind for a plain transport error', async () => {
    const fetchSnapshotPage = createPageFetchMock(async () =>
      makePage({ kiloSessionId: 'ses-1', nextCursor: null })
    );

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    expect(
      atomValue<SnapshotHistoryFailure | null>(config.store, mgr.atoms.failedHistoryKind)
    ).toBeNull();

    mockSessionCallbacks.onError?.('Connection to agent lost');

    expect(
      atomValue<SnapshotHistoryFailure | null>(config.store, mgr.atoms.failedHistoryKind)
    ).toBeNull();
    expect(atomValue<string | null>(config.store, mgr.atoms.error)).toBe(
      'Connection to agent lost'
    );
  });

  it('surfaces non-retryable failure on initial load and disables further older loads', async () => {
    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce({ kind: 'too_large' as const })
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }));

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));

    expect(atomValue<string | null>(config.store, mgr.atoms.error)).not.toBeNull();
    // No cursor was set, so hasOlderMessages must remain false and the
    // backend must not be hit again.
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
    await mgr.loadOlderMessages();
    expect(fetchSnapshotPage.mock.calls).toHaveLength(1);
  });

  it('keeps existing messages and exposes retryable older error when loadOlderMessages fails retryably', async () => {
    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }))
      .mockResolvedValueOnce({ kind: 'retryable_failure' as const });

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    const messageCountBefore = atomValue<StoredMessage[]>(
      config.store,
      mgr.atoms.messagesList
    ).length;
    expect(messageCountBefore).toBe(0);

    await mgr.loadOlderMessages();

    expect(atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)).toEqual({
      kind: 'retryable',
    });
    // Cursor must remain so a retry can pick it up.
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
    expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'cursor-A' });

    // Retryable retry — backend should be hit again and succeed.
    fetchSnapshotPage.mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: null }));
    await mgr.loadOlderMessages();

    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);
    expect(
      atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
    ).toBeNull();
  });

  it('treats a null older page outcome as terminal invalid_data and stops hitting the backend', async () => {
    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }))
      .mockResolvedValueOnce(null)
      .mockResolvedValue(makePage({ kiloSessionId: 'ses-1', nextCursor: null }));

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    await mgr.loadOlderMessages();

    expect(atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)).toEqual({
      kind: 'invalid_data',
    });
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);

    // A second call should be a no-op (no backend hit).
    await mgr.loadOlderMessages();
    expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);
  });

  it('rejects an older page whose session id does not match the active session', async () => {
    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }))
      .mockResolvedValueOnce(
        makePage({
          kiloSessionId: 'ses-other',
          messages: [makePageMessage('msg-other', 'ses-1', 'other')],
          nextCursor: null,
          omittedItemCount: 5,
        })
      );

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    await mgr.loadOlderMessages();

    const messages = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
    expect(messages.map(m => m.info.id)).not.toContain('msg-other');
    // The cursor must stay at the previously known value so a later valid page can continue.
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
    expect(atomValue<number>(config.store, mgr.atoms.olderMessagesOmittedItemCount)).toBe(0);
    expect(
      atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
    ).toBeNull();
  });

  it('marks non-retryable older failures as terminal and stops hitting the backend', async () => {
    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }))
      .mockResolvedValueOnce({ kind: 'invalid_data' as const })
      .mockResolvedValue(makePage({ kiloSessionId: 'ses-1', nextCursor: null }));

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    await mgr.loadOlderMessages();

    expect(atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)).toEqual({
      kind: 'invalid_data',
    });
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);

    // A second call should be a no-op (no backend hit).
    await mgr.loadOlderMessages();
    expect(fetchSnapshotPage.mock.calls).toHaveLength(2);
  });

  it('advances the cursor on an empty older page with a non-null continuation', async () => {
    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }))
      .mockResolvedValueOnce(
        makePage({ kiloSessionId: 'ses-1', messages: [], nextCursor: 'cursor-B' })
      )
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: null }));

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

    await mgr.loadOlderMessages();
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

    await mgr.loadOlderMessages();
    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);

    // The empty-with-cursor page must not have caused an infinite loop — we
    // made forward progress (3 calls total: initial, empty, final).
    expect(fetchSnapshotPage.mock.calls).toHaveLength(3);
  });

  it('exposes isLoadingOlderMessages while a load is in flight', async () => {
    let resolvePage: (value: SessionSnapshotPageOutcome) => void = () => undefined;
    const slowPage = new Promise<SessionSnapshotPageOutcome>(resolve => {
      resolvePage = resolve;
    });

    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage
      .mockResolvedValueOnce(makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-A' }))
      .mockReturnValueOnce(slowPage);

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    await mgr.switchSession(kiloId('ses-1'));

    const loading = mgr.loadOlderMessages();
    expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(true);

    resolvePage(makePage({ kiloSessionId: 'ses-1', nextCursor: null }));
    await loading;

    expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
  });

  it('loadOlderMessages keeps the rest of a page when one replayed row throws', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fetchSnapshotPage = createPageFetchMock(async (_id, options) =>
        options.cursor
          ? makePage({
              messages: [
                makePageMessage('msg-old-1', 'ses-1', 'first older row'),
                makePageMessage('msg-old-2', 'ses-1', 'poisoned older row'),
                makePageMessage('msg-old-3', 'ses-1', 'third older row'),
              ],
              nextCursor: 'cursor-C',
            })
          : makePage({
              messages: [makePageMessage('msg-initial', 'ses-1', 'initial row')],
              nextCursor: 'cursor-A',
            })
      );
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      const storage = latestStorage;
      if (!storage) throw new Error('expected session storage');
      // The manager replays through the storage instance it holds on
      // `sessionStorageAtom`, which is this same object: overriding the method
      // in place is what its chat processor calls for each row.
      expect(storage).toBe(mockSession.storage);
      const realUpsertMessage = storage.upsertMessage.bind(storage);
      let replayedRows = 0;
      storage.upsertMessage = info => {
        replayedRows += 1;
        if (info.id === 'msg-old-2') throw new Error('storage exploded');
        realUpsertMessage(info);
      };

      await mgr.loadOlderMessages();

      // The override is the path the replay takes: every page row reached it,
      // and the poisoned one is the only row it refused.
      const rows = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      expect(rows.map(row => row.info.id).sort()).toEqual([
        'msg-initial',
        'msg-old-1',
        'msg-old-3',
      ]);
      expect(replayedRows).toBe(3);
      expect(rows.find(row => row.info.id === 'msg-old-1')?.parts.map(part => part.id)).toEqual([
        'msg-old-1-text',
      ]);
      // Rows after the refused one still arrive.
      expect(rows.find(row => row.info.id === 'msg-old-3')?.parts.map(part => part.id)).toEqual([
        'msg-old-3-text',
      ]);

      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toBeNull();
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to replay'),
        expect.any(Error)
      );
      // The page advanced past itself: the next load continues from its cursor.
      await mgr.loadOlderMessages();
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'cursor-C' });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('loadOlderMessages clears the loader and keeps the cursor when applying a page throws', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fetchSnapshotPage = createPageFetchMock(async (_id, options) =>
        options.cursor
          ? {
              ...makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-B' }),
              // A page the replay cannot iterate at all: `for…of` throws out of
              // `replayMessagesIntoStorage`, so `applyPage` never applies it.
              messages: new Proxy([], {
                get(target, property, receiver) {
                  if (property === Symbol.iterator || property === 'map') {
                    throw new Error('poisoned page');
                  }
                  return Reflect.get(target, property, receiver);
                },
              }) as unknown as SessionSnapshotPage['messages'],
            }
          : makePage({
              messages: [makePageMessage('msg-initial', 'ses-1', 'initial row')],
              nextCursor: 'cursor-A',
            })
      );
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      await expect(mgr.loadOlderMessages()).resolves.toBeUndefined();

      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toEqual({ kind: 'retryable' });
      // A failed page must not claim the history is exhausted.
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'cursor-A' });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to apply an older page'),
        expect.any(Error)
      );

      await expect(mgr.loadOlderMessages()).resolves.toBeUndefined();
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'cursor-A' });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('keeps a page whose row the replay skips and stores the rest', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fetchSnapshotPage = createPageFetchMock(async (_id, options) =>
        options.cursor
          ? {
              ...makePage({ kiloSessionId: 'ses-1', nextCursor: 'cursor-B' }),
              // A row with no info is one the replay deliberately skips. It
              // must not abort the page, and it must not be named in the
              // retained-history entry either.
              messages: [
                makePageMessage('msg-good-1', 'ses-1', 'good row one'),
                { parts: [] } as unknown as SessionSnapshotPage['messages'][number],
                makePageMessage('msg-good-2', 'ses-1', 'good row two'),
              ],
            }
          : makePage({
              messages: [makePageMessage('msg-initial', 'ses-1', 'initial row')],
              nextCursor: 'cursor-A',
            })
      );
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));

      await expect(mgr.loadOlderMessages()).resolves.toBeUndefined();

      expect(atomValue<boolean>(config.store, mgr.atoms.isLoadingOlderMessages)).toBe(false);
      // The page was applied: both readable rows are stored and no error is
      // reported for the row the transcript cannot describe.
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toBeNull();
      expect(
        atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).map(m => m.info.id)
      ).toEqual(['msg-good-1', 'msg-good-2', 'msg-initial']);
      // The page was applied, so its cursor is consumed and the next load
      // continues past it instead of retrying it.
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'cursor-A' });

      await mgr.loadOlderMessages();
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'cursor-B' });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not let a late initial page from an earlier switchSession clobber the active session when both target the same session id', async () => {
    // Regression: the initial-page callback used to read `loadOlderGeneration`
    // at invocation time. A second `switchSession` to the same session id
    // advances the generation in `clearAllAtoms()` before the first
    // switch's `onInitialPageLoaded` callback runs, so the stale page
    // passed the generation check (equal to the new generation) and
    // overwrote the active session's cursor / messages / omitted-item
    // count. The fix captures the generation synchronously when the
    // callback is created.
    let resolveFirstPage: (value: SessionSnapshotPageOutcome) => void = () => undefined;
    const firstPagePromise = new Promise<SessionSnapshotPageOutcome>(resolve => {
      resolveFirstPage = resolve;
    });
    const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
    fetchSnapshotPage.mockReturnValueOnce(firstPagePromise).mockResolvedValueOnce(
      makePage({
        kiloSessionId: 'ses-1',
        nextCursor: 'current-cursor',
        messages: [makePageMessage('msg-current', 'ses-1', 'current')],
        omittedItemCount: 0,
      })
    );

    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);

    // Wait for the first switchSession to fully set up: the first
    // session.connect() must have kicked off the slow fetchSnapshotPage
    // and wired its `onInitialPageLoaded` callback before the second
    // switchSession advances `switchGeneration` and tears the first
    // switchSession's setup down.
    const first = mgr.switchSession(kiloId('ses-1'));
    await first;

    const second = mgr.switchSession(kiloId('ses-1'));
    await second;
    // Flush microtasks so the second switch's page is delivered through
    // `onInitialPageLoaded` and the active session's pagination state is
    // settled before we resolve the stale first page.
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
    expect(atomValue<number>(config.store, mgr.atoms.olderMessagesOmittedItemCount)).toBe(0);
    expect(
      atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).map(m => m.info.id)
    ).toEqual(['msg-current']);

    // The first switch's slow page eventually resolves. Its stale
    // cursor, messages, and omitted count must not overwrite the
    // active session's pagination state.
    resolveFirstPage(
      makePage({
        kiloSessionId: 'ses-1',
        nextCursor: 'stale-cursor',
        messages: [makePageMessage('msg-stale', 'ses-1', 'stale')],
        omittedItemCount: 99,
      })
    );
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
    expect(atomValue<number>(config.store, mgr.atoms.olderMessagesOmittedItemCount)).toBe(0);
    expect(
      atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).map(m => m.info.id)
    ).toEqual(['msg-current']);
  });

  describe('page replay tool lifecycle ordering', () => {
    const taskMessageId = 'msg-task';
    const taskPartId = 'part-task';

    function taskPartBase(): Omit<ToolPart, 'state'> {
      return {
        id: taskPartId,
        sessionID: 'ses-1',
        messageID: taskMessageId,
        type: 'tool',
        callID: 'call-task',
        tool: 'task',
      };
    }

    function runningTaskPart(start = 1): ToolPart {
      return {
        ...taskPartBase(),
        state: { status: 'running', input: {}, time: { start } },
      };
    }

    function completedTaskPart(end: number): ToolPart {
      return {
        ...taskPartBase(),
        state: {
          status: 'completed',
          input: {},
          output: 'done',
          title: 'task',
          metadata: {},
          time: { start: 1, end },
        },
      };
    }

    function erroredTaskPart(end: number): ToolPart {
      return {
        ...taskPartBase(),
        state: { status: 'error', input: {}, error: 'boom', time: { start: 1, end } },
      };
    }

    function taskMessage(part: Part): SessionSnapshotPage['messages'][number] {
      return { info: stubUserMessage({ id: taskMessageId, sessionID: 'ses-1' }), parts: [part] };
    }

    function cachedTaskPage(part: Part): SessionSnapshotPage {
      return {
        info: { id: 'ses-1' },
        messages: [taskMessage(part)],
        nextCursor: null,
        omittedItemCount: 0,
      };
    }

    function storedTaskPart(
      config: SessionManagerConfig,
      mgr: ReturnType<typeof createSessionManager>
    ): ToolPart {
      const messages = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      const message = messages.find(m => m.info.id === taskMessageId);
      if (!message) throw new Error('task message missing');
      const part = message.parts.find(p => p.id === taskPartId);
      if (!part || part.type !== 'tool') throw new Error('task part missing');
      return part;
    }

    it('applies a replayed terminal task part over the cached running part', async () => {
      const readCachedSnapshotPage = jest.fn().mockResolvedValue(cachedTaskPage(runningTaskPart()));
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({ kiloSessionId: 'ses-1', messages: [taskMessage(completedTaskPart(250))] })
      );
      const config = createMockConfig({ readCachedSnapshotPage, fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await new Promise<void>(resolve => setImmediate(resolve));

      expect(storedTaskPart(config, mgr).state.status).toBe('completed');
    });

    it('keeps a live running task when a replayed terminal predates the live update', async () => {
      const livePage = deferred<SessionSnapshotPageOutcome>();
      const readCachedSnapshotPage = jest.fn().mockResolvedValue(cachedTaskPage(runningTaskPart()));
      const fetchSnapshotPage = createPageFetchMock(() => livePage.promise);
      const config = createMockConfig({ readCachedSnapshotPage, fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      if (!latestStorage) throw new Error('expected session storage');
      const livePart = runningTaskPart();
      latestStorage.upsertPart(taskMessageId, livePart, 200);
      mockSessionCallbacks.onEvent?.({
        type: 'message.part.updated',
        part: livePart,
        time: 200,
      });

      livePage.resolve(
        makePage({ kiloSessionId: 'ses-1', messages: [taskMessage(completedTaskPart(150))] })
      );
      await new Promise<void>(resolve => setImmediate(resolve));

      expect(storedTaskPart(config, mgr).state.status).toBe('running');
    });

    it('keeps a snapshotted running task when the replayed terminal settled before the live run', async () => {
      // Reopen replay: the cached transcript holds the live run's running part
      // (start = 2026), and the freshly fetched page delivers the stale stored
      // terminal whose settle time is 2023-11-16 — older than the live run. The
      // page replay must not flip the snapshotted running task to completed.
      const readCachedSnapshotPage = jest
        .fn()
        .mockResolvedValue(cachedTaskPage(runningTaskPart(1_789_655_865_076)));
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({
          kiloSessionId: 'ses-1',
          messages: [taskMessage(completedTaskPart(1_700_100_006_000))],
        })
      );
      const config = createMockConfig({ readCachedSnapshotPage, fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await new Promise<void>(resolve => setImmediate(resolve));

      expect(storedTaskPart(config, mgr).state.status).toBe('running');
    });

    it('keeps a live running task when the cached terminal is stale (reverse replay order)', async () => {
      // Reverse reopen order: the cached transcript holds a stored terminal
      // that settled in 2023, while the freshly fetched page delivers the live
      // run (start = 2026) of the same part. The newer run replaces the stale
      // cached terminal instead of being dropped as a backwards step.
      const readCachedSnapshotPage = jest
        .fn()
        .mockResolvedValue(cachedTaskPage(completedTaskPart(1_700_100_006_000)));
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({
          kiloSessionId: 'ses-1',
          messages: [taskMessage(runningTaskPart(1_789_655_865_076))],
        })
      );
      const config = createMockConfig({ readCachedSnapshotPage, fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await new Promise<void>(resolve => setImmediate(resolve));

      expect(storedTaskPart(config, mgr).state.status).toBe('running');
    });

    it('applies a replayed error task part over the cached running part', async () => {
      const readCachedSnapshotPage = jest.fn().mockResolvedValue(cachedTaskPage(runningTaskPart()));
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({ kiloSessionId: 'ses-1', messages: [taskMessage(erroredTaskPart(250))] })
      );
      const config = createMockConfig({ readCachedSnapshotPage, fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await new Promise<void>(resolve => setImmediate(resolve));

      const part = storedTaskPart(config, mgr);
      expect(part.state.status).toBe('error');
      expect(part.state.status).not.toBe('completed');
      if (part.state.status !== 'error') throw new Error('expected error part');
      expect(part.state.error).toBe('boom');
    });
  });

  describe('trimRetainedHistory', () => {
    function makeMessages(prefix: string, count: number): SessionSnapshotPage['messages'] {
      return Array.from({ length: count }, (_, i) =>
        makePageMessage(`${prefix}-${i}`, 'ses-1', `${prefix}-${i}`)
      );
    }

    it('is a no-op below the window', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({
          kiloSessionId: 'ses-1',
          messages: makeMessages('init', 5),
          nextCursor: 'cursor-A',
        })
      );
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(5);

      mgr.trimRetainedHistory();

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(5);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
    });

    it('is a no-op with an empty stack even above the window (never trims the initial page)', async () => {
      const fetchSnapshotPage = createPageFetchMock(async () =>
        makePage({
          kiloSessionId: 'ses-1',
          messages: makeMessages('init', 250),
          nextCursor: 'cursor-A',
        })
      );
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(250);

      mgr.trimRetainedHistory();

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(250);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
    });

    it('drops the oldest loaded page above the window, restores its cursor, and loadOlderMessages brings it back', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (_id, options) => {
        if (!options.cursor) {
          return makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('init', 150),
            nextCursor: 'cursor-A',
          });
        }
        if (options.cursor === 'cursor-A') {
          return makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('old', 100),
            nextCursor: 'cursor-B',
          });
        }
        return makePage({ kiloSessionId: 'ses-1', nextCursor: null });
      });
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.loadOlderMessages();

      const before = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      expect(before).toHaveLength(250);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

      mgr.trimRetainedHistory();

      const after = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      expect(after).toHaveLength(150);
      expect(after.map(m => m.info.id)).not.toContain('old-0');
      expect(after.map(m => m.info.id)).toContain('init-0');
      // Cursor restored to the pre-page value, so more history is available again.
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

      // loadOlderMessages re-fetches from the restored cursor and brings the page back.
      await mgr.loadOlderMessages();
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(250);
    });

    it('keeps a contiguous recent window when only one of several older pages is trimmed', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (_id, options) => {
        const pages: Record<string, { prefix: string; count: number; nextCursor: string | null }> =
          {
            start: { prefix: 'init', count: 100, nextCursor: 'cursor-A' },
            'cursor-A': { prefix: 'olderA', count: 50, nextCursor: 'cursor-B' },
            'cursor-B': { prefix: 'olderB', count: 50, nextCursor: 'cursor-C' },
            'cursor-C': { prefix: 'olderC', count: 50, nextCursor: null },
          };
        const page = pages[options.cursor ?? 'start'];
        if (!page) throw new Error('Unexpected history cursor');
        return makePage({
          kiloSessionId: 'ses-1',
          messages: makeMessages(page.prefix, page.count),
          nextCursor: page.nextCursor,
        });
      });
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);
      await mgr.switchSession(kiloId('ses-1'));
      await mgr.loadOlderMessages();
      await mgr.loadOlderMessages();
      await mgr.loadOlderMessages();

      mgr.trimRetainedHistory();

      const retained = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).map(
        message => message.info.id
      );
      expect(retained).toHaveLength(200);
      expect(retained).toContain('olderA-0');
      expect(retained).toContain('olderB-0');
      expect(retained).not.toContain('olderC-0');
      await mgr.loadOlderMessages();
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith(
        kiloId('ses-1'),
        expect.objectContaining({ cursor: 'cursor-C' })
      );
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(250);
    });

    it('restores the continuation immediately before all trimmed pages', async () => {
      const calls: Array<{ cursor?: string }> = [];
      const fetchSnapshotPage = createPageFetchMock(async (_id, options) => {
        calls.push({ ...options });
        if (!options.cursor) {
          return makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('init', 150),
            nextCursor: 'cursor-A',
          });
        }
        if (options.cursor === 'cursor-A') {
          return makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('oldA', 100),
            nextCursor: 'cursor-B',
          });
        }
        if (options.cursor === 'cursor-B') {
          return makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('oldB', 100),
            nextCursor: null,
          });
        }
        return makePage({ kiloSessionId: 'ses-1', nextCursor: null });
      });
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.loadOlderMessages(); // pageA (cursor-A)
      await mgr.loadOlderMessages(); // pageB (cursor-B)

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(350);

      mgr.trimRetainedHistory();

      // Both older pages drop (350 -> 150); only the initial page survives.
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(150);

      calls.length = 0;
      await mgr.loadOlderMessages();
      expect(calls[calls.length - 1]).toEqual({ cursor: 'cursor-A' });
      const ids = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList).map(
        m => m.info.id
      );
      expect(ids).toContain('oldA-0');
      expect(ids).not.toContain('oldB-0');
    });

    // Loads one older page, fails the next one terminally, then trims the loaded
    // page out of the retained window. The rewound cursor points at a page the
    // backend already served, so the advertised load must really fetch.
    async function trimAfterTerminalOlderPageFailure(
      terminal: SessionSnapshotPageOutcome | null
    ): Promise<void> {
      const loadedPage = makePage({
        kiloSessionId: 'ses-1',
        messages: makeMessages('old', 100),
        nextCursor: 'cursor-B',
      });
      const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
      fetchSnapshotPage
        .mockResolvedValueOnce(
          makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('init', 150),
            nextCursor: 'cursor-A',
          })
        )
        .mockResolvedValueOnce(loadedPage)
        .mockResolvedValueOnce(terminal)
        .mockResolvedValueOnce(loadedPage);

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.loadOlderMessages();
      await mgr.loadOlderMessages();

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(250);
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).not.toBeNull();
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(false);

      mgr.trimRetainedHistory();

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(150);
      // `hasOlderMessages` is the load control's promise: a true value must
      // produce a real backend fetch from the restored cursor.
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

      await mgr.loadOlderMessages();
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'cursor-A' });
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(250);
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toBeNull();
    }

    it('clears an invalid_data older-page failure when the trim rewinds to a cursor that already loaded', async () => {
      await trimAfterTerminalOlderPageFailure({ kind: 'invalid_data' });
    });

    it('clears a too_large older-page failure when the trim rewinds to a cursor that already loaded', async () => {
      await trimAfterTerminalOlderPageFailure({ kind: 'too_large' });
    });

    it('clears a worker-404 older-page failure when the trim rewinds to a cursor that already loaded', async () => {
      await trimAfterTerminalOlderPageFailure(null);
    });

    it('keeps a retryable older-page error and its retry path when the trim rewinds the cursor', async () => {
      const fetchSnapshotPage = jest.fn() as jest.MockedFunction<SessionSnapshotPageFetch>;
      fetchSnapshotPage
        .mockResolvedValueOnce(
          makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('init', 150),
            nextCursor: 'cursor-A',
          })
        )
        .mockResolvedValueOnce(
          makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('old', 100),
            nextCursor: 'cursor-B',
          })
        )
        .mockResolvedValueOnce({ kind: 'retryable_failure' })
        .mockResolvedValueOnce(
          makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('old', 100),
            nextCursor: 'cursor-B',
          })
        );

      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.loadOlderMessages();
      await mgr.loadOlderMessages();
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toEqual({ kind: 'retryable' });

      mgr.trimRetainedHistory();

      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(150);
      // A retryable failure is retried in place, so the trim leaves its banner
      // up instead of clearing it with a terminal latch.
      expect(
        atomValue<{ kind: string } | null>(config.store, mgr.atoms.olderMessagesError)
      ).toEqual({ kind: 'retryable' });
      expect(atomValue<boolean>(config.store, mgr.atoms.hasOlderMessages)).toBe(true);

      await mgr.loadOlderMessages();
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith('ses-1', { cursor: 'cursor-A' });
      expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(250);
    });

    it('does not evict a root older page when hydrated child rows push the shared store over the window', async () => {
      const fetchSnapshotPage = createPageFetchMock(async (id, options) => {
        if (id === kiloId('child-1')) {
          return makePage({
            kiloSessionId: 'child-1',
            messages: Array.from({ length: 150 }, (_, i) =>
              makePageMessage(`child-${i}`, 'child-1', `child-${i}`)
            ),
            nextCursor: null,
          });
        }
        if (!options.cursor) {
          return makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('init', 150),
            nextCursor: 'cursor-A',
          });
        }
        if (options.cursor === 'cursor-A') {
          return makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('old', 40),
            nextCursor: 'cursor-B',
          });
        }
        return makePage({ kiloSessionId: 'ses-1', nextCursor: null });
      });
      const config = createMockConfig({ fetchSnapshotPage });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      await mgr.loadOlderMessages();
      await mgr.hydrateChildSession(kiloId('child-1'));

      const before = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      expect(before).toHaveLength(190);
      expect(before.map(m => m.info.id)).toContain('old-0');

      mgr.trimRetainedHistory();

      const after = atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList);
      expect(after).toHaveLength(190);
      expect(after.map(m => m.info.id)).toContain('old-0');
      expect(after.map(m => m.info.id)).toContain('init-0');
    });
  });

  it('recomputes the message list once for a bulk older-page replay', async () => {
    const fetchSnapshotPage = createPageFetchMock(async (_id, options) =>
      options.cursor
        ? makePage({
            kiloSessionId: 'ses-1',
            messages: Array.from({ length: 25 }, (_, i) =>
              makePageMessage(`old-${String(i).padStart(2, '0')}`, 'ses-1', `older ${i}`)
            ),
            nextCursor: null,
          })
        : makePage({
            kiloSessionId: 'ses-1',
            messages: [makePageMessage('init-0', 'ses-1', 'initial')],
            nextCursor: 'cursor-A',
          })
    );
    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);
    await mgr.switchSession(kiloId('ses-1'));

    let recomputations = 0;
    const counted = atom(get => {
      recomputations += 1;
      return get(mgr.atoms.messagesList);
    });
    const unsubscribe = config.store.sub(counted, () => {});
    config.store.get(counted);
    recomputations = 0;

    await mgr.loadOlderMessages();

    config.store.get(counted);
    expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(26);
    expect(recomputations).toBe(1);
    unsubscribe();
    mgr.destroy();
  });

  it('recomputes the message list once for a bulk trimRetainedHistory deletion', async () => {
    const makeMessages = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) =>
        makePageMessage(`${prefix}-${String(i).padStart(3, '0')}`, 'ses-1', `${prefix} ${i}`)
      );
    const fetchSnapshotPage = createPageFetchMock(async (_id, options) =>
      options.cursor
        ? makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('old', 100),
            nextCursor: null,
          })
        : makePage({
            kiloSessionId: 'ses-1',
            messages: makeMessages('init', 150),
            nextCursor: 'cursor-A',
          })
    );
    const config = createMockConfig({ fetchSnapshotPage });
    const mgr = createSessionManager(config);
    await mgr.switchSession(kiloId('ses-1'));
    await mgr.loadOlderMessages();
    expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(250);

    let recomputations = 0;
    const counted = atom(get => {
      recomputations += 1;
      return get(mgr.atoms.messagesList);
    });
    const unsubscribe = config.store.sub(counted, () => {});
    config.store.get(counted);
    recomputations = 0;

    mgr.trimRetainedHistory();

    config.store.get(counted);
    expect(atomValue<StoredMessage[]>(config.store, mgr.atoms.messagesList)).toHaveLength(150);
    expect(recomputations).toBe(1);
    unsubscribe();
    mgr.destroy();
  });

  describe('supportsAttachments gate', () => {
    it('remote with unknown capabilities reports supported (optimistic default)', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);

      // An absent heartbeat / sessions.list capability stays supported.
      mockSessionCallbacks.onCliCapabilitiesReported?.(undefined);
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);
    });

    it('resolved row with an explicit negative downgrades supportsAttachments', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({
        type: 'remote',
        kiloSessionId: kiloId('ses-1'),
        capabilities: { attachments: false },
      });

      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);
    });

    it('explicit attachments: false downgrades supportsAttachments', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);

      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: false });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);
    });

    it('explicit false -> true upgrade flips supportsAttachments true', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: false });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);

      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: true });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);
    });

    it('true -> false downgrade flips supportsAttachments false', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: true });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);

      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: false });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);
    });

    it('true -> absent stays true (optimistic default)', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });

      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: true });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);

      mockSessionCallbacks.onCliCapabilitiesReported?.(undefined);
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);
    });

    it('cloud-agent reports supported', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({
        type: 'cloud-agent',
        kiloSessionId: kiloId('ses-1'),
        cloudAgentSessionId: cloudAgentId('agent-1'),
      });

      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);
    });

    it('read-only reports unsupported even with an unknown capability', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'read-only', kiloSessionId: kiloId('ses-1') });

      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);
    });

    it('a consumer without the remote attachment-parts path keeps remote unsupported', async () => {
      // Web's CloudChatPage knows only the cloud-only `attachments` field, so
      // an optimistic remote gate would show a paperclip whose send the
      // session manager rejects. The consumer declares the missing path by
      // omitting `supportsRemoteAttachmentParts`.
      const config = createMockConfig({ supportsRemoteAttachmentParts: false });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);

      // No capability value makes it supported for that consumer.
      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: true });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);
      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: false });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(false);

      // cloud-agent still flows through the cloud-only field it does know.
      mockSessionCallbacks.onResolved?.({
        type: 'cloud-agent',
        kiloSessionId: kiloId('ses-1'),
        cloudAgentSessionId: cloudAgentId('agent-1'),
      });
      expect(atomValue<boolean>(config.store, mgr.atoms.supportsAttachments)).toBe(true);
    });
  });

  describe('send attachment gating', () => {
    it('cloud-agent send with attachments forwards to session.send', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      const attachments = {
        path: '12345678-1234-4234-9234-123456789abc',
        files: ['87654321-4321-4321-8321-cba987654321.md'],
      };
      mockSession.send.mockResolvedValue(undefined);

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachments,
      });

      expect(accepted).toBe(true);
      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'claude-3-5-sonnet' },
        },
        attachments,
      });
    });

    it('cloud-agent send with attachments: undefined drops the field', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSession.send.mockResolvedValue(undefined);

      await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachments: undefined,
      });

      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: { providerID: 'kilo', modelID: 'claude-3-5-sonnet' },
        },
      });
      expect(
        (
          mockSession.send.mock.calls[0] as [
            {
              attachments?: unknown;
            },
          ]
        )[0].attachments
      ).toBeUndefined();
    });

    it('remote with explicit attachments:false + attachmentParts rejects before transport send', async () => {
      const onSendFailed = jest.fn();
      const config = createMockConfig({ onSendFailed });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: false });
      mockSession.send.mockResolvedValue(undefined);

      const attachmentParts: RemoteAttachmentPart[] = [
        {
          type: 'file',
          mime: 'text/plain',
          filename: 'file.txt',
          url: 'https://example.com/file.txt',
        },
      ];

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachmentParts,
      });

      expect(accepted).toBe(false);
      expect(mockSession.send).not.toHaveBeenCalled();
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(onSendFailed).toHaveBeenCalledWith(
        'Hello',
        expect.any(String),
        expect.objectContaining({
          message: 'Only capable remote CLI sessions support attachments',
        })
      );
    });

    it('remote with CLI support but no consumer parts path rejects before transport send', async () => {
      // The UI gate reports a remote session supported only for a consumer
      // that declared `supportsRemoteAttachmentParts`, so a caller that
      // supplies parts without that declaration must not have them forwarded.
      const onSendFailed = jest.fn();
      const config = createMockConfig({
        onSendFailed,
        supportsRemoteAttachmentParts: false,
      });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: true });
      mockSession.send.mockResolvedValue(undefined);

      const attachmentParts: RemoteAttachmentPart[] = [
        {
          type: 'file',
          mime: 'text/plain',
          filename: 'file.txt',
          url: 'https://example.com/file.txt',
        },
      ];

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachmentParts,
      });

      expect(accepted).toBe(false);
      expect(mockSession.send).not.toHaveBeenCalled();
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(onSendFailed).toHaveBeenCalledWith(
        'Hello',
        expect.any(String),
        expect.objectContaining({
          message: 'Only capable remote CLI sessions support attachments',
        })
      );
    });

    it('read-only + attachmentParts rejects before transport send', async () => {
      const onSendFailed = jest.fn();
      const config = createMockConfig({ onSendFailed });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'read-only', kiloSessionId: kiloId('ses-1') });
      mockSession.send.mockResolvedValue(undefined);

      const attachmentParts: RemoteAttachmentPart[] = [
        {
          type: 'file',
          mime: 'text/plain',
          filename: 'file.txt',
          url: 'https://example.com/file.txt',
        },
      ];

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachmentParts,
      });

      expect(accepted).toBe(false);
      expect(mockSession.send).not.toHaveBeenCalled();
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(onSendFailed).toHaveBeenCalledWith(
        'Hello',
        expect.any(String),
        expect.objectContaining({
          message: 'Only capable remote CLI sessions support attachments',
        })
      );
    });

    it('non-cloud + attachments rejects before transport send', async () => {
      const onSendFailed = jest.fn();
      const config = createMockConfig({ onSendFailed });
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.send.mockResolvedValue(undefined);

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachments: {
          path: '12345678-1234-4234-9234-123456789abc',
          files: ['87654321-4321-4321-8321-cba987654321.md'],
        },
      });

      expect(accepted).toBe(false);
      expect(mockSession.send).not.toHaveBeenCalled();
      expect(atomValue<string | null>(config.store, mgr.atoms.failedPrompt)).toBe('Hello');
      expect(onSendFailed).toHaveBeenCalledWith(
        'Hello',
        expect.any(String),
        expect.objectContaining({
          message: 'Only Cloud Agent sessions support attachments',
        })
      );
    });

    it('remote with unknown capability + attachmentParts forwards to session.send', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSession.send.mockResolvedValue(undefined);

      const attachmentParts: RemoteAttachmentPart[] = [
        {
          type: 'file',
          mime: 'text/plain',
          filename: 'file.txt',
          url: 'https://example.com/file.txt',
        },
      ];

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachmentParts,
      });

      expect(accepted).toBe(true);
      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
        },
        attachmentParts,
      });
    });

    it('capable remote + attachmentParts forwards to session.send', async () => {
      const config = createMockConfig();
      const mgr = createSessionManager(config);

      await mgr.switchSession(kiloId('ses-1'));
      mockSessionCallbacks.onResolved?.({ type: 'remote', kiloSessionId: kiloId('ses-1') });
      mockSessionCallbacks.onCliCapabilitiesReported?.({ attachments: true });
      mockSession.send.mockResolvedValue(undefined);

      const attachmentParts: RemoteAttachmentPart[] = [
        {
          type: 'file',
          mime: 'text/plain',
          filename: 'file.txt',
          url: 'https://example.com/file.txt',
        },
      ];

      const accepted = await mgr.send({
        payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'claude-3-5-sonnet' },
        attachmentParts,
      });

      expect(accepted).toBe(true);
      expect(mockSession.send).toHaveBeenCalledWith({
        messageId: expect.stringMatching(/^msg_/),
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
        },
        attachmentParts,
      });
    });
  });
});

describe('createSessionManager — spawned session open', () => {
  const notFound = { data: { code: 'NOT_FOUND' } };

  const settle = async (): Promise<void> => {
    jest.advanceTimersByTime(10);
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps a just-spawned NOT_FOUND out of the terminal state and retries the open', async () => {
    const fetchSession = jest
      .fn()
      .mockRejectedValueOnce(notFound)
      .mockRejectedValueOnce(notFound)
      .mockResolvedValue(defaultFetchedSession);
    const config = createMockConfig({
      fetchSession,
      spawnedSessionOpen: { graceMs: 10_000, maxAttempts: 5, retryDelayMs: 1 },
    });
    const mgr = createSessionManager(config);
    mgr.noteSpawnedSession(kiloId('ses-1'));

    await mgr.switchSession(kiloId('ses-1'));

    expect(atomValue(config.store, mgr.atoms.statusIndicator)).toBeNull();
    await settle();
    await settle();
    expect(fetchSession.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(
      atomValue<{ code?: string } | null>(config.store, mgr.atoms.statusIndicator)?.code
    ).not.toBe('child-session-not-found');
  });

  it('fails immediately when the option is absent', async () => {
    const fetchSession = jest.fn().mockRejectedValue(notFound);
    const config = createMockConfig({ fetchSession });
    const mgr = createSessionManager(config);
    mgr.noteSpawnedSession(kiloId('ses-1'));

    await mgr.switchSession(kiloId('ses-1'));

    expect(atomValue<{ code?: string } | null>(config.store, mgr.atoms.statusIndicator)?.code).toBe(
      'child-session-not-found'
    );
    expect(fetchSession).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending retry when the user switches to another session', async () => {
    const fetchSession = jest.fn((id: KiloSessionId) =>
      id === kiloId('ses-2') ? Promise.resolve(defaultFetchedSession) : Promise.reject(notFound)
    );
    const config = createMockConfig({
      fetchSession,
      spawnedSessionOpen: { graceMs: 10_000, maxAttempts: 5, retryDelayMs: 10 },
    });
    const mgr = createSessionManager(config);
    mgr.noteSpawnedSession(kiloId('ses-1'));

    await mgr.switchSession(kiloId('ses-1'));
    const callsForSpawned = (): number =>
      fetchSession.mock.calls.filter(([id]) => id === kiloId('ses-1')).length;
    expect(callsForSpawned()).toBe(1);

    await mgr.switchSession(kiloId('ses-2'));
    for (let attempt = 0; attempt < 3; attempt += 1) await settle();

    expect(callsForSpawned()).toBe(1);
  });

  it('cancels a pending retry on dispose', async () => {
    const fetchSession = jest.fn().mockRejectedValue(notFound);
    const config = createMockConfig({
      fetchSession,
      spawnedSessionOpen: { graceMs: 10_000, maxAttempts: 5, retryDelayMs: 10 },
    });
    const mgr = createSessionManager(config);
    mgr.noteSpawnedSession(kiloId('ses-1'));

    await mgr.switchSession(kiloId('ses-1'));
    expect(fetchSession).toHaveBeenCalledTimes(1);

    mgr.destroy();
    for (let attempt = 0; attempt < 3; attempt += 1) await settle();

    expect(fetchSession).toHaveBeenCalledTimes(1);
  });

  it('stops scheduling retries once the same session is denied terminally', async () => {
    const fetchSession = jest.fn().mockRejectedValue(notFound);
    const config = createMockConfig({
      fetchSession,
      spawnedSessionOpen: { graceMs: 10_000, maxAttempts: 1, retryDelayMs: 10 },
    });
    const mgr = createSessionManager(config);
    mgr.noteSpawnedSession(kiloId('ses-1'));

    await mgr.switchSession(kiloId('ses-1'));
    for (let attempt = 0; attempt < 6; attempt += 1) await settle();

    expect(fetchSession).toHaveBeenCalledTimes(2);
    expect(atomValue<{ code?: string } | null>(config.store, mgr.atoms.statusIndicator)?.code).toBe(
      'child-session-not-found'
    );
  });

  it('evicts a spawned entry once its grace has passed when a new id is noted', async () => {
    const fetchSession = jest.fn().mockRejectedValue(notFound);
    const config = createMockConfig({
      fetchSession,
      spawnedSessionOpen: { graceMs: 1_000, maxAttempts: 5, retryDelayMs: 10 },
    });
    const mgr = createSessionManager(config);

    mgr.noteSpawnedSession(kiloId('ses-stale'));
    jest.advanceTimersByTime(5_000);
    mgr.noteSpawnedSession(kiloId('ses-fresh'));

    await mgr.switchSession(kiloId('ses-stale'));
    expect(fetchSession.mock.calls.filter(([id]) => id === kiloId('ses-stale'))).toHaveLength(1);
    expect(atomValue<{ code?: string } | null>(config.store, mgr.atoms.statusIndicator)?.code).toBe(
      'child-session-not-found'
    );

    await mgr.switchSession(kiloId('ses-fresh'));
    await settle();
    expect(
      fetchSession.mock.calls.filter(([id]) => id === kiloId('ses-fresh')).length
    ).toBeGreaterThan(1);
  });

  it('gives up after maxAttempts so a session that never appears still surfaces', async () => {
    const config = createMockConfig({
      fetchSession: jest.fn().mockRejectedValue(notFound),
      spawnedSessionOpen: { graceMs: 10_000, maxAttempts: 2, retryDelayMs: 1 },
    });
    const mgr = createSessionManager(config);
    mgr.noteSpawnedSession(kiloId('ses-1'));

    await mgr.switchSession(kiloId('ses-1'));
    for (let attempt = 0; attempt < 6; attempt += 1) await settle();

    expect(atomValue<{ code?: string } | null>(config.store, mgr.atoms.statusIndicator)?.code).toBe(
      'child-session-not-found'
    );
  });
});
