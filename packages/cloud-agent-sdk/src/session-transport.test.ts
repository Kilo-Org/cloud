import { createStore } from 'jotai';
import { assistantMsg, createEventHelpers, textPart, toolPart } from './__fixtures__/helpers';
import { createSessionManager } from './session-manager';
import { sessionSnapshotFailureMessage } from './snapshot-page';
import { createCloudAgentSession, REMOTE_SESSION_CREATION_NOT_SUPPORTED } from './session';
import type { CloudAgentSession } from './session';
import type { CloudAgentApi } from './transport';
import type {
  CloudAgentSessionId,
  CloudSessionMetadata,
  CloudSessionSnapshotPage,
  CachedSessionSnapshotPage,
  KiloSessionId,
  ResolvedSession,
  SessionSnapshotPage,
  SessionSnapshotPageOutcome,
  ToolPart,
} from './types';
import type { UserWebSystemEvent } from './user-web-connection';
import { createMemoryStorage } from './storage/memory';
import { orderMessageIds } from './storage/helpers';
import type { SessionStorage } from './storage/types';
import { kiloId, cloudAgentId, makeSnapshot, stubTextPart, stubUserMessage } from './test-helpers';

// WebSocket mock — needed because connect() → resolveSession → transport → WS

type MockWebSocket = {
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close: jest.Mock;
  send: jest.Mock;
  readyState: number;
};

let mockWs: MockWebSocket;

beforeEach(() => {
  mockWs = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    close: jest.fn(),
    send: jest.fn(),
    readyState: 1,
  };
  // @ts-expect-error -- minimal WebSocket mock
  global.WebSocket = jest.fn(() => mockWs);
  (global.WebSocket as unknown as Record<string, number>).OPEN = 1;
});

afterEach(() => {
  // @ts-expect-error -- cleanup
  delete global.WebSocket;
});

const kiloSessionId = kiloId('ses_transport-tests');
const cloudAgentSessionId = cloudAgentId('agent_12345678-1234-1234-1234-123456789abc');

function createMockApi(): CloudAgentApi & {
  send: jest.Mock;
  interrupt: jest.Mock;
  answer: jest.Mock;
  reject: jest.Mock;
  respondToPermission: jest.Mock;
} {
  return {
    send: jest.fn(() => Promise.resolve('sent')),
    interrupt: jest.fn(() => Promise.resolve('interrupted')),
    answer: jest.fn(() => Promise.resolve('answered')),
    reject: jest.fn(() => Promise.resolve('rejected')),
    respondToPermission: jest.fn(() => Promise.resolve('responded')),
  };
}

function createCloudAgentResolvedSession(api: CloudAgentApi): CloudAgentSession {
  return createCloudAgentSession({
    kiloSessionId,
    resolveSession: async () => ({
      type: 'cloud-agent' as const,
      kiloSessionId,
      cloudAgentSessionId,
    }),
    transport: {
      getTicket: () => 'ticket',
      api,
      fetchSnapshot: () => Promise.resolve(makeSnapshot({ id: 'ses_transport-tests' })),
    },
    websocketBaseUrl: 'ws://localhost:9999',
  });
}

async function connectSession(session: CloudAgentSession): Promise<void> {
  session.connect();
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
  mockWs.onopen?.(new Event('open'));
}

function createUserWebConnection() {
  let systemListener: ((event: UserWebSystemEvent) => void) | undefined;
  return {
    retain: jest.fn(() => jest.fn()),
    connect: jest.fn(),
    disconnect: jest.fn(),
    destroy: jest.fn(),
    isConnected: jest.fn(() => false),
    socketPhase: jest.fn(() => 'absent' as const),
    onConnectionChange: jest.fn(() => jest.fn()),
    isReconnectExhausted: jest.fn(() => false),
    onReconnectExhaustionChange: jest.fn(() => jest.fn()),
    retryConnection: jest.fn(),
    subscribeToCliSession: jest.fn(() => jest.fn()),
    sendCommand: jest.fn((_sessionId: string, command: string) =>
      Promise.resolve(
        command === 'list_models'
          ? { protocolVersion: 1, providers: [], truncated: false }
          : { ok: true }
      )
    ),
    sendCommandToConnection: jest.fn(),
    onCliEvent: jest.fn(() => jest.fn()),
    onSystemEvent: jest.fn((listener: (event: UserWebSystemEvent) => void) => {
      systemListener = listener;
      return jest.fn();
    }),
    onReconnect: jest.fn(() => jest.fn()),
    onSessionEvent: jest.fn(() => jest.fn()),
    emitSystem(event: UserWebSystemEvent) {
      systemListener?.(event);
    },
  };
}

function emitSessionsListOwner(
  connection: ReturnType<typeof createUserWebConnection>,
  sessionId: KiloSessionId
): void {
  connection.emitSystem({
    event: 'sessions.list',
    data: {
      sessions: [{ id: sessionId, status: 'active', title: 'Remote', connectionId: 'owner' }],
    },
  });
}

function emitHeartbeatOwner(
  connection: ReturnType<typeof createUserWebConnection>,
  sessionId: KiloSessionId
): void {
  connection.emitSystem({
    event: 'sessions.heartbeat',
    data: {
      connectionId: 'owner',
      sessions: [{ id: sessionId, status: 'active', title: 'Remote' }],
    },
  });
}

describe('cached transcript refresh event pipeline', () => {
  it('retains omitted cached messages and parts throughout delayed stale REST and WebSocket replay until explicit removal', async () => {
    jest.useFakeTimers();
    const store = createStore();
    const omittedMessage = {
      info: stubUserMessage({ id: 'msg-omitted', sessionID: kiloSessionId }),
      parts: [
        stubTextPart({
          id: 'part-omitted-message',
          messageID: 'msg-omitted',
          sessionID: kiloSessionId,
          text: 'Cached message missing from REST',
        }),
      ],
    };
    const retainedMessage = {
      info: stubUserMessage({ id: 'msg-retained', sessionID: kiloSessionId }),
      parts: [
        stubTextPart({
          id: 'part-0-retained',
          messageID: 'msg-retained',
          sessionID: kiloSessionId,
          text: 'Cached text',
        }),
        stubTextPart({
          id: 'part-1-omitted',
          messageID: 'msg-retained',
          sessionID: kiloSessionId,
          text: 'Cached part missing from REST',
        }),
      ],
    };
    const cached: SessionSnapshotPage = {
      info: { id: kiloSessionId },
      messages: [omittedMessage, retainedMessage],
      nextCursor: null,
      omittedItemCount: 0,
    };
    const stale: SessionSnapshotPageOutcome = {
      ...cached,
      kind: 'success',
      messages: [{ ...retainedMessage, parts: retainedMessage.parts.slice(0, 1) }],
      nextCursor: 'older-cursor',
      watermarkEventId: 12,
    };
    const fetchSnapshotPage = jest.fn(
      async (id: KiloSessionId): Promise<SessionSnapshotPageOutcome> => {
        if (id !== kiloSessionId) {
          return { ...cached, kind: 'success', info: { id }, messages: [] };
        }
        await new Promise(resolve => setTimeout(resolve, 1500));
        return stale;
      }
    );
    const manager = createSessionManager({
      store,
      resolveSession: async id => ({ type: 'cloud-agent', kiloSessionId: id, cloudAgentSessionId }),
      getTicket: () => 'ticket',
      fetchSnapshot: async id => makeSnapshot({ id }),
      fetchSnapshotPage,
      readCachedSnapshotPage: async id => (id === kiloSessionId ? cached : null),
      websocketBaseUrl: 'ws://localhost:9999',
      userWebConnection: createUserWebConnection(),
      api: createMockApi(),
      prepare: jest.fn(),
      initiate: jest.fn(),
      fetchSession: async id => ({
        kiloSessionId: id,
        cloudAgentSessionId,
        title: null,
        organizationId: null,
        gitUrl: null,
        gitBranch: null,
        mode: null,
        model: null,
        variant: null,
        repository: null,
        isInitiated: true,
        isPreparingAsync: false,
        prompt: null,
        initialMessageId: null,
        associatedPr: null,
      }),
    });
    let unsubscribe = () => {};
    try {
      await manager.switchSession(kiloId('ses-other'));
      await jest.advanceTimersByTimeAsync(0);
      await manager.switchSession(kiloSessionId);
      await jest.advanceTimersByTimeAsync(0);
      expect(store.get(manager.atoms.messagesList)).toEqual(cached.messages);
      expect(store.get(manager.atoms.isLoading)).toBe(false);
      expect(store.get(manager.atoms.isRefreshingCachedTranscript)).toBe(true);
      expect(fetchSnapshotPage).toHaveBeenLastCalledWith(kiloSessionId, {});
      expect(global.WebSocket).toHaveBeenCalledTimes(1);

      const transcripts = [store.get(manager.atoms.messagesList)];
      unsubscribe = store.sub(manager.atoms.messagesList, () => {
        transcripts.push(store.get(manager.atoms.messagesList));
      });
      await jest.advanceTimersByTimeAsync(1499);
      expect(store.get(manager.atoms.messagesList)).toEqual(cached.messages);
      expect(store.get(manager.atoms.isRefreshingCachedTranscript)).toBe(true);
      await jest.advanceTimersByTimeAsync(1);
      expect(store.get(manager.atoms.messagesList)).toEqual(cached.messages);
      expect(store.get(manager.atoms.isRefreshingCachedTranscript)).toBe(false);
      expect(store.get(manager.atoms.hasOlderMessages)).toBe(true);
      expect(global.WebSocket).toHaveBeenCalledTimes(2);
      expect(String(jest.mocked(global.WebSocket).mock.calls.at(-1)?.[0])).toContain('fromId=0');

      const events = createEventHelpers(cloudAgentSessionId);
      const deliver = (event: ReturnType<typeof events.createEvent>) => {
        mockWs.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
      };
      mockWs.onopen?.(new Event('open'));
      deliver(events.createEvent('connected', { bootstrapPending: true }));
      for (const message of cached.messages) {
        deliver(events.kilocode('message.updated', { info: message.info }));
        for (const part of message.parts) {
          deliver(events.kilocode('message.part.updated', { part }));
        }
      }
      deliver(events.createEvent('bootstrap.complete', {}));
      expect(store.get(manager.atoms.messagesList)).toEqual(cached.messages);
      for (const transcript of transcripts) {
        expect(transcript).toEqual(cached.messages);
      }
      unsubscribe();

      deliver(
        events.kilocode('message.part.removed', {
          sessionID: kiloSessionId,
          messageID: retainedMessage.info.id,
          partID: retainedMessage.parts[1].id,
        })
      );
      expect(store.get(manager.atoms.messagesList)).toEqual([
        omittedMessage,
        { ...retainedMessage, parts: retainedMessage.parts.slice(0, 1) },
      ]);
      deliver(
        events.kilocode('message.removed', {
          sessionID: kiloSessionId,
          messageID: omittedMessage.info.id,
        })
      );
      expect(store.get(manager.atoms.messagesList)).toEqual([
        { ...retainedMessage, parts: retainedMessage.parts.slice(0, 1) },
      ]);
    } finally {
      unsubscribe();
      manager.destroy();
      jest.useRealTimers();
    }
  });
});

describe('Cloud Agent worktree refresh event pipeline', () => {
  it.each([false, true])(
    'signals every idle reconnect independently of chat replay (cursor: %p)',
    async withReplayCursor => {
      jest.useFakeTimers();
      const store = createStore();
      const fetchSnapshot = jest.fn(() => Promise.resolve(makeSnapshot({ id: kiloSessionId })));
      const pageshow = {
        handler: undefined as ((event: { persisted: boolean }) => void) | undefined,
      };
      const manager = createSessionManager({
        store,
        resolveSession: async () => ({ type: 'cloud-agent', kiloSessionId, cloudAgentSessionId }),
        getTicket: () => 'ticket',
        fetchSnapshot,
        websocketBaseUrl: 'ws://localhost:9999',
        userWebConnection: createUserWebConnection(),
        api: createMockApi(),
        prepare: jest.fn(),
        initiate: jest.fn(),
        fetchSession: async () => ({
          kiloSessionId,
          cloudAgentSessionId,
          title: null,
          organizationId: null,
          gitUrl: null,
          gitBranch: null,
          mode: null,
          model: null,
          variant: null,
          repository: null,
          isInitiated: true,
          isPreparingAsync: false,
          prompt: null,
          initialMessageId: null,
          associatedPr: null,
        }),
        lifecycleHooks: {
          onPageshow: handler => {
            pageshow.handler = handler;
            return jest.fn();
          },
        },
      });
      const sendEnvelope = (streamEventType: string, data: unknown, eventId = 0) => {
        mockWs.onmessage?.({
          data: JSON.stringify({
            eventId,
            sessionId: cloudAgentSessionId,
            streamEventType,
            timestamp: '2026-09-02T00:00:00.000Z',
            data,
          }),
        } as MessageEvent);
      };
      const listener = jest.fn();
      const unsubscribe = store.sub(manager.atoms.worktreeChangesRefresh, listener);
      try {
        await manager.switchSession(kiloSessionId);
        await jest.advanceTimersByTimeAsync(0);
        expect(store.get(manager.atoms.worktreeChangesRefresh)).toBeNull();
        sendEnvelope('connected', { sessionStatus: { type: 'idle' } });
        expect(store.get(manager.atoms.worktreeChangesRefresh)).toEqual({
          cloudSessionId: cloudAgentSessionId,
          connectionVersion: 1,
        });
        expect(listener).toHaveBeenCalledTimes(1);
        if (withReplayCursor) sendEnvelope('heartbeat', {}, 12);
        fetchSnapshot.mockImplementation(() => new Promise(() => {}));

        for (let reconnect = 1; reconnect <= 2; reconnect++) {
          const previousSignal = store.get(manager.atoms.worktreeChangesRefresh);
          pageshow.handler?.({ persisted: true });
          await jest.advanceTimersByTimeAsync(0);
          expect(store.get(manager.atoms.activity)).toEqual({ type: 'idle' });
          sendEnvelope('connected', { sessionStatus: { type: 'idle' } });
          expect(store.get(manager.atoms.activity)).toEqual({ type: 'idle' });
          expect(store.get(manager.atoms.worktreeChangesRefresh)).toEqual({
            cloudSessionId: cloudAgentSessionId,
            connectionVersion: reconnect + 1,
          });
          expect(store.get(manager.atoms.worktreeChangesRefresh)).not.toBe(previousSignal);
          expect(listener).toHaveBeenCalledTimes(reconnect + 1);
          expect(fetchSnapshot).toHaveBeenCalledTimes(withReplayCursor ? 1 : reconnect + 1);
          const url = String(jest.mocked(global.WebSocket).mock.calls.at(-1)?.[0]);
          expect(url).toContain(withReplayCursor ? 'fromId=12' : 'replay=false');
        }

        sendEnvelope('kilocode', {
          type: 'message.updated',
          properties: { info: assistantMsg('msg-assistant', 'msg-user', kiloSessionId) },
        });
        sendEnvelope('kilocode', {
          type: 'message.part.updated',
          properties: { part: toolPart('part-tool', 'msg-assistant', 'bash', kiloSessionId) },
        });
        sendEnvelope('cloud.message.sent', { messageId: 'msg-user' });
        sendEnvelope('kilocode', {
          type: 'session.status',
          properties: { sessionID: kiloSessionId, status: { type: 'busy' } },
        });
        expect(store.get(manager.atoms.messagesList)).toHaveLength(1);
        expect(store.get(manager.atoms.activity)).toEqual({ type: 'busy' });
        const activity = store.get(manager.atoms.activity);
        const status = store.get(manager.atoms.agentStatus);
        const cloudStatus = store.get(manager.atoms.cloudStatus);
        const messages = store.get(manager.atoms.messagesList);
        const pending = store.get(manager.atoms.pendingMessages);
        for (const revision of [2, 2, 1, 3]) {
          const previousSignal = store.get(manager.atoms.worktreeChangesRefresh);
          sendEnvelope('cloud.worktree.changes.ready', { revision }, 13);
          expect(store.get(manager.atoms.worktreeChangesRefresh)).toEqual({
            cloudSessionId: cloudAgentSessionId,
            revision: Math.max(2, revision),
            connectionVersion: 3,
          });
          if (revision <= (previousSignal?.revision ?? 0)) {
            expect(store.get(manager.atoms.worktreeChangesRefresh)).toBe(previousSignal);
          } else {
            expect(store.get(manager.atoms.worktreeChangesRefresh)).not.toBe(previousSignal);
          }
          expect(store.get(manager.atoms.activity)).toBe(activity);
          expect(store.get(manager.atoms.agentStatus)).toBe(status);
          expect(store.get(manager.atoms.cloudStatus)).toBe(cloudStatus);
          expect(store.get(manager.atoms.messagesList)).toBe(messages);
          expect(store.get(manager.atoms.pendingMessages)).toBe(pending);
        }
        const oldOnMessage = mockWs.onmessage;
        manager.destroy();
        oldOnMessage?.({
          data: JSON.stringify({
            eventId: 14,
            sessionId: cloudAgentSessionId,
            streamEventType: 'cloud.worktree.changes.ready',
            timestamp: '2026-09-02T00:00:00.000Z',
            data: { revision: 4 },
          }),
        } as MessageEvent);
        expect(store.get(manager.atoms.worktreeChangesRefresh)).toBeNull();
      } finally {
        unsubscribe();
        manager.destroy();
        jest.useRealTimers();
      }
    }
  );
});

describe('session transport delegation (cloud agent)', () => {
  it('session.send() delegates to api.send with resolved cloudAgentSessionId', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);

    await connectSession(session);
    await session.send({
      messageId: 'msg_123456789abc123456789AB001',
      payload: {
        type: 'prompt',
        prompt: 'hello',
        mode: 'auto',
        model: { providerID: 'kilo', modelID: 'test/model-1' },
      },
    });

    expect(api.send).toHaveBeenCalledTimes(1);
    expect(api.send).toHaveBeenCalledWith({
      sessionId: cloudAgentSessionId,
      messageId: 'msg_123456789abc123456789AB001',
      payload: { type: 'prompt', prompt: 'hello', mode: 'auto', model: 'test/model-1' },
    });

    session.destroy();
  });

  it('session.send() delegates canonical attachment references', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.txt'],
    };

    await connectSession(session);
    await session.send({
      messageId: 'msg_123456789abc123456789AB002',
      payload: {
        type: 'prompt',
        prompt: 'hello',
        mode: 'auto',
        model: { providerID: 'kilo', modelID: 'test/model-1' },
      },
      attachments,
    });

    expect(api.send).toHaveBeenCalledWith({
      sessionId: cloudAgentSessionId,
      messageId: 'msg_123456789abc123456789AB002',
      payload: { type: 'prompt', prompt: 'hello', mode: 'auto', model: 'test/model-1' },
      attachments,
    });

    session.destroy();
  });

  it('session.interrupt() delegates to api.interrupt with resolved cloudAgentSessionId', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);

    await connectSession(session);
    await session.interrupt();

    expect(api.interrupt).toHaveBeenCalledTimes(1);
    expect(api.interrupt).toHaveBeenCalledWith({ sessionId: cloudAgentSessionId });

    session.destroy();
  });

  it('session.answer() delegates to api.answer with resolved cloudAgentSessionId', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);

    await connectSession(session);
    await session.answer({ requestId: 'req-1', answers: [['yes']] });

    expect(api.answer).toHaveBeenCalledTimes(1);
    expect(api.answer).toHaveBeenCalledWith({
      sessionId: cloudAgentSessionId,
      requestId: 'req-1',
      answers: [['yes']],
    });

    session.destroy();
  });

  it('session.reject() delegates to api.reject with resolved cloudAgentSessionId', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);

    await connectSession(session);
    await session.reject({ requestId: 'req-2' });

    expect(api.reject).toHaveBeenCalledTimes(1);
    expect(api.reject).toHaveBeenCalledWith({
      sessionId: cloudAgentSessionId,
      requestId: 'req-2',
    });

    session.destroy();
  });

  it.each(['answer', 'reject'] as const)(
    '%s clears the acknowledged question without a live resolution event',
    async action => {
      const api = createMockApi();
      let acknowledge: (result: { success: boolean }) => void = () => {};
      api[action].mockImplementationOnce(
        () =>
          new Promise(resolve => {
            acknowledge = resolve;
          })
      );
      const session = createCloudAgentResolvedSession(api);
      await connectSession(session);
      const questions = [{ question: 'Pick one', header: 'Q', options: [] }];
      session.state.process({ type: 'question.asked', requestId: 'req-1', questions });
      session.state.process({ type: 'question.asked', requestId: 'req-2', questions });

      const submission =
        action === 'answer'
          ? session.answer({ requestId: 'req-1', answers: [['yes']] })
          : session.reject({ requestId: 'req-1' });
      expect(session.state.getQuestion()?.requestId).toBe('req-1');
      acknowledge({ success: true });
      await submission;

      expect(session.state.getQuestion()?.requestId).toBe('req-2');
      session.state.process({ type: 'question.replied', requestId: 'req-1' });
      expect(session.state.getQuestion()?.requestId).toBe('req-2');
      if (action === 'answer') {
        await session.answer({ requestId: 'req-2', answers: [['yes']] });
      } else {
        await session.reject({ requestId: 'req-2' });
      }
      expect(session.state.getQuestion()).toBeNull();
      session.destroy();
    }
  );

  it.each(['answer', 'reject'] as const)(
    '%s keeps the question available for retry when submission fails',
    async action => {
      const api = createMockApi();
      api[action].mockRejectedValueOnce(new Error('Network error'));
      api[action].mockResolvedValueOnce({ success: false });
      const session = createCloudAgentResolvedSession(api);
      await connectSession(session);
      session.state.process({
        type: 'question.asked',
        requestId: 'req-1',
        questions: [{ question: 'Pick one', header: 'Q', options: [] }],
      });

      const submit = () =>
        action === 'answer'
          ? session.answer({ requestId: 'req-1', answers: [['yes']] })
          : session.reject({ requestId: 'req-1' });
      await expect(submit()).rejects.toThrow('Network error');
      expect(session.state.getQuestion()?.requestId).toBe('req-1');
      await expect(submit()).rejects.toThrow('Please try again.');
      expect(session.state.getQuestion()?.requestId).toBe('req-1');
      session.destroy();
    }
  );

  it('session.respondToPermission() delegates to api.respondToPermission', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);

    await connectSession(session);
    await session.respondToPermission({ requestId: 'req-3', response: 'once' });

    expect(api.respondToPermission).toHaveBeenCalledTimes(1);
    expect(api.respondToPermission).toHaveBeenCalledWith({
      sessionId: cloudAgentSessionId,
      requestId: 'req-3',
      response: 'once',
    });

    session.destroy();
  });

  it('session.createRemoteSession() rejects for cloud-agent sessions', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);

    await connectSession(session);
    await expect(session.createRemoteSession()).rejects.toThrow(
      REMOTE_SESSION_CREATION_NOT_SUPPORTED
    );

    session.destroy();
  });
});

describe('commands throw before transport is connected', () => {
  it('session.send() throws if called before connect()', () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);

    expect(() => session.send({ payload: { type: 'prompt', prompt: 'hello' } })).toThrow(
      'CloudAgentSession transport.send is not configured'
    );

    session.destroy();
  });

  it('session.interrupt() throws if called before connect()', () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);

    expect(() => session.interrupt()).toThrow(
      'CloudAgentSession transport.interrupt is not configured'
    );

    session.destroy();
  });
});

describe('session transport missing command methods (read-only session)', () => {
  function createHistoricalSession(): CloudAgentSession {
    return createCloudAgentSession({
      kiloSessionId: kiloId('ses_historical'),
      resolveSession: async () => ({
        type: 'read-only' as const,
        kiloSessionId: kiloId('ses_historical'),
      }),
      transport: {
        fetchSnapshot: () => Promise.resolve(makeSnapshot({ id: 'ses_historical' })),
      },
    });
  }

  async function connectHistorical(session: CloudAgentSession): Promise<void> {
    session.connect();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
  }

  it('session.send() throws for read-only session', async () => {
    const session = createHistoricalSession();
    await connectHistorical(session);

    expect(() => session.send({ payload: { type: 'prompt', prompt: 'hello' } })).toThrow(
      'CloudAgentSession transport.send is not configured'
    );

    session.destroy();
  });

  it('session.interrupt() throws for read-only session', async () => {
    const session = createHistoricalSession();
    await connectHistorical(session);

    expect(() => session.interrupt()).toThrow(
      'CloudAgentSession transport.interrupt is not configured'
    );

    session.destroy();
  });

  it('session.answer() throws for read-only session', async () => {
    const session = createHistoricalSession();
    await connectHistorical(session);

    expect(() => session.answer({ requestId: 'req-3', answers: [[]] })).toThrow(
      'CloudAgentSession transport.answer is not configured'
    );

    session.destroy();
  });

  it('session.reject() throws for read-only session', async () => {
    const session = createHistoricalSession();
    await connectHistorical(session);

    expect(() => session.reject({ requestId: 'req-4' })).toThrow(
      'CloudAgentSession transport.reject is not configured'
    );

    session.destroy();
  });
});

describe('remote session send via typed transport methods', () => {
  const cliKiloSessionId = kiloId('ses_cli-live-session');

  it('uses the required user web connection without constructing a viewer socket', async () => {
    const userWebConnection = createUserWebConnection();
    const session = createCloudAgentSession({
      kiloSessionId: cliKiloSessionId,
      resolveSession: async () => ({ type: 'remote' as const, kiloSessionId: cliKiloSessionId }),
      transport: { userWebConnection },
    });

    session.connect();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    emitSessionsListOwner(userWebConnection, cliKiloSessionId);
    await Promise.resolve();

    await session.send({ payload: { type: 'prompt', prompt: 'Hello remote' } });

    expect(userWebConnection.subscribeToCliSession).toHaveBeenCalledWith(cliKiloSessionId);
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      cliKiloSessionId,
      'send_message',
      expect.objectContaining({ sessionID: cliKiloSessionId }),
      'owner'
    );
    expect(jest.mocked(global.WebSocket)).not.toHaveBeenCalled();
    session.destroy();
  });

  it('formats remote sends through userWebConnection using kiloSessionId', async () => {
    const userWebConnection = createUserWebConnection();
    const session = createCloudAgentSession({
      kiloSessionId: cliKiloSessionId,
      resolveSession: async () => ({
        type: 'remote' as const,
        kiloSessionId: cliKiloSessionId,
      }),
      transport: { userWebConnection },
    });

    session.connect();
    await new Promise(r => setTimeout(r, 0));
    emitHeartbeatOwner(userWebConnection, cliKiloSessionId);
    await Promise.resolve();

    await session.send({
      payload: {
        type: 'prompt',
        prompt: 'Hello world',
        mode: 'code',
        model: { providerID: 'kilo', modelID: 'test/model-1' },
      },
    });

    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      cliKiloSessionId,
      'send_message',
      {
        sessionID: cliKiloSessionId,
        parts: [{ type: 'text', text: 'Hello world' }],
        agent: 'code',
      },
      'owner'
    );
    session.destroy();
  });
});

describe('session capabilities', () => {
  it('canSend is true after connecting a cloud agent session', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);
    await connectSession(session);
    expect(session.canSend).toBe(true);
    session.destroy();
  });

  it('canSend is false before connect()', () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);
    expect(session.canSend).toBe(false);
    session.destroy();
  });

  it('canSend is true after a remote session owner is observed', async () => {
    const cliKiloSessionId = kiloId('ses_cli-live');
    const userWebConnection = createUserWebConnection();
    const session = createCloudAgentSession({
      kiloSessionId: cliKiloSessionId,
      resolveSession: async () => ({
        type: 'remote' as const,
        kiloSessionId: cliKiloSessionId,
      }),
      transport: { userWebConnection },
    });

    session.connect();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    emitSessionsListOwner(userWebConnection, cliKiloSessionId);

    expect(session.canSend).toBe(true);
    session.destroy();
  });

  it('canSend is false after connecting a read-only session', async () => {
    const session = createCloudAgentSession({
      kiloSessionId: kiloId('ses_historical'),
      resolveSession: async () => ({
        type: 'read-only' as const,
        kiloSessionId: kiloId('ses_historical'),
      }),
      transport: {
        fetchSnapshot: () => Promise.resolve(makeSnapshot({ id: 'ses_historical' })),
      },
    });

    session.connect();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));

    expect(session.canSend).toBe(false);
    session.destroy();
  });

  it('canInterrupt is true after connecting a cloud agent session', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);
    await connectSession(session);
    expect(session.canInterrupt).toBe(true);
    session.destroy();
  });

  it('canInterrupt is false before connect()', () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);
    expect(session.canInterrupt).toBe(false);
    session.destroy();
  });

  it('canInterrupt is false for read-only sessions', async () => {
    const session = createCloudAgentSession({
      kiloSessionId: kiloId('ses_historical'),
      resolveSession: async () => ({
        type: 'read-only' as const,
        kiloSessionId: kiloId('ses_historical'),
      }),
      transport: {
        fetchSnapshot: () => Promise.resolve(makeSnapshot({ id: 'ses_historical' })),
      },
    });

    session.connect();
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));

    expect(session.canInterrupt).toBe(false);
    session.destroy();
  });
});

describe('delivery callback plumbing', () => {
  it('forwards onMessageQueued / onMessageCompleted / onMessageFailed through to service state', async () => {
    const onMessageQueued = jest.fn();
    const onMessageCompleted = jest.fn();
    const onMessageFailed = jest.fn();

    const api = createMockApi();
    const session = createCloudAgentSession({
      kiloSessionId,
      resolveSession: async () => ({
        type: 'cloud-agent' as const,
        kiloSessionId,
        cloudAgentSessionId,
      }),
      transport: {
        getTicket: () => 'ticket',
        api,
        fetchSnapshot: () => Promise.resolve(makeSnapshot({ id: 'ses_transport-tests' })),
      },
      websocketBaseUrl: 'ws://localhost:9999',
      onMessageQueued,
      onMessageCompleted,
      onMessageFailed,
    });

    session.state.process({ type: 'cloud.message.queued', messageId: 'm1' });
    expect(onMessageQueued).toHaveBeenCalledWith('m1');

    session.state.process({ type: 'cloud.message.completed', messageId: 'm1' });
    expect(onMessageCompleted).toHaveBeenCalledWith('m1');

    session.state.process({
      type: 'cloud.message.failed',
      messageId: 'm2',
      error: 'boom',
      reason: 'exhausted',
      attempts: 5,
    });
    expect(onMessageFailed).toHaveBeenCalledWith('m2', {
      status: 'failed',
      error: 'boom',
      reason: 'exhausted',
      attempts: 5,
    });

    session.destroy();
  });
});

describe('Cloud delivery queue authority', () => {
  it.each([{ queued: ['delivered'] }, { queued: [] }])(
    'ignores Kilo queue snapshots after handoff (queued: $queued)',
    async ({ queued }) => {
      const session = createCloudAgentResolvedSession(createMockApi());
      await connectSession(session);
      const deliver = (streamEventType: string, data: unknown) => {
        mockWs.onmessage?.({
          data: JSON.stringify({
            eventId: 0,
            sessionId: cloudAgentSessionId,
            streamEventType,
            timestamp: new Date().toISOString(),
            data,
          }),
        } as MessageEvent);
      };

      try {
        deliver('connected', {});
        deliver('cloud.message.queued', { messageId: 'delivered', content: 'First prompt' });
        deliver('cloud.message.sent', { messageId: 'delivered' });
        expect(session.state.getPendingMessages().has('delivered')).toBe(false);

        deliver('kilocode', {
          type: 'message.updated',
          properties: { info: assistantMsg('reply', 'delivered', kiloSessionId) },
        });
        deliver('kilocode', {
          type: 'session.status',
          properties: { sessionID: kiloSessionId, status: { type: 'busy' } },
        });
        deliver('cloud.message.queued', { messageId: 'waiting', content: 'Next prompt' });
        deliver('kilocode', {
          type: 'session.queue.changed',
          properties: { sessionID: kiloSessionId, queued },
        });

        expect([...session.state.getPendingMessages()]).toEqual([
          ['waiting', { status: 'queued' }],
        ]);
        expect(session.state.getActiveMessageId()).toBe('delivered');
        expect(session.state.getActivity()).toEqual({ type: 'busy' });
        expect(session.storage.getMessageInfo('reply')).toMatchObject({ parentID: 'delivered' });
      } finally {
        session.destroy();
      }
    }
  );
});

describe('queued message cancellation replay', () => {
  it.each(['live', 'replay', 'after replay'] as const)(
    'keeps a failed prompt before a successful retry (%s failure)',
    async mode => {
      const replay = mode !== 'live';
      const session = createCloudAgentResolvedSession(createMockApi());
      await connectSession(session);
      const deliver = (streamEventType: string, data: unknown, created = 100) => {
        mockWs.onmessage?.({
          data: JSON.stringify({
            eventId: 0,
            sessionId: cloudAgentSessionId,
            streamEventType,
            timestamp: new Date(created).toISOString(),
            data,
          }),
        } as MessageEvent);
      };
      deliver('connected', { bootstrapPending: replay });
      if (!replay) {
        session.storage.upsertMessage({
          ...stubUserMessage({ id: 'failed', sessionID: kiloSessionId, time: { created: 60_000 } }),
          synthetic: true,
        });
      }
      deliver('cloud.message.queued', { messageId: 'failed', content: 'Fix the message order' });
      if (mode === 'after replay') {
        deliver('bootstrap.complete', {});
        expect(session.storage.getMessageInfo('failed')).toMatchObject({
          synthetic: true,
          queuedAt: 100,
        });
      }
      deliver('cloud.message.failed', {
        messageId: 'failed',
        reason: 'billing_unavailable',
        error: 'Billing is temporarily unavailable',
        delivery: 'queued',
        accepted: false,
      });
      deliver('kilocode', {
        type: 'message.updated',
        properties: {
          info: stubUserMessage({ id: 'retry', sessionID: kiloSessionId, time: { created: 200 } }),
        },
      });
      deliver('kilocode', {
        type: 'message.updated',
        properties: {
          info: {
            ...assistantMsg('answer', 'retry', kiloSessionId),
            time: { created: 300, completed: 400 },
          },
        },
      });
      if (mode === 'replay') deliver('bootstrap.complete', {});

      const ids = session.storage.getMessageIds();
      const messages = new Map(
        ids.flatMap(id => {
          const info = session.storage.getMessageInfo(id);
          return info ? [[id, info] as const] : [];
        })
      );
      expect(orderMessageIds(ids, messages)).toEqual(['failed', 'retry', 'answer']);
      expect(messages.get('failed')).toMatchObject({ synthetic: true, queuedAt: 100 });
      expect(session.state.getPendingMessages().get('failed')).toMatchObject({ status: 'failed' });
      session.destroy();
    }
  );

  it.each([
    ['pending', false],
    ['pending', true],
    ['failed', false],
    ['failed', true],
  ] as const)(
    'keeps a %s queued prompt below later steps of the running turn (replay=%s)',
    async (delivery, replay) => {
      const session = createCloudAgentResolvedSession(createMockApi());
      await connectSession(session);
      const deliver = (streamEventType: string, data: unknown, created: number) => {
        mockWs.onmessage?.({
          data: JSON.stringify({
            eventId: 0,
            sessionId: cloudAgentSessionId,
            streamEventType,
            timestamp: new Date(created).toISOString(),
            data,
          }),
        } as MessageEvent);
      };
      const step = (id: string, created: number) =>
        deliver(
          'kilocode',
          {
            type: 'message.updated',
            properties: {
              info: { ...assistantMsg(id, 'prompt', kiloSessionId), time: { created } },
            },
          },
          created
        );
      deliver('connected', { bootstrapPending: replay }, 0);
      deliver(
        'kilocode',
        {
          type: 'message.updated',
          properties: {
            info: stubUserMessage({
              id: 'prompt',
              sessionID: kiloSessionId,
              time: { created: 900 },
            }),
          },
        },
        900
      );
      step('step-1', 1000);
      deliver('cloud.message.queued', { messageId: 'queued', content: 'Follow up' }, 1500);
      if (delivery === 'failed') {
        deliver(
          'cloud.message.failed',
          {
            messageId: 'queued',
            reason: 'preparation_timeout',
            error: 'Workspace setup timed out',
            delivery: 'queued',
            accepted: false,
          },
          1800
        );
      }
      step('step-2', 2000);
      if (replay) deliver('bootstrap.complete', {}, 2100);

      const ids = session.storage.getMessageIds();
      const messages = new Map(
        ids.flatMap(id => {
          const info = session.storage.getMessageInfo(id);
          return info ? [[id, info] as const] : [];
        })
      );
      expect(orderMessageIds(ids, messages)).toEqual(['prompt', 'step-1', 'step-2', 'queued']);
      expect(messages.get('queued')).toMatchObject({ queuedAt: 1500, synthetic: true });
      expect(session.state.getPendingMessages().get('queued')?.status).toBe(
        delivery === 'failed' ? 'failed' : 'queued'
      );
      session.destroy();
    }
  );

  it('retains a failed unaccepted command row after replay', async () => {
    const session = createCloudAgentResolvedSession(createMockApi());
    await connectSession(session);
    for (const [streamEventType, data] of [
      ['cloud.message.queued', { messageId: 'command', content: '/review main' }],
      [
        'cloud.message.failed',
        {
          messageId: 'command',
          accepted: false,
          delivery: 'queued',
          reason: 'preparation_timeout',
        },
      ],
      ['connected', {}],
    ]) {
      mockWs.onmessage?.({
        data: JSON.stringify({
          eventId: 0,
          sessionId: cloudAgentSessionId,
          streamEventType,
          timestamp: new Date().toISOString(),
          data,
        }),
      } as MessageEvent);
    }
    expect(session.storage.getMessageIds()).toEqual(['command']);
    expect(session.storage.getParts('command')).toEqual([
      expect.objectContaining({ text: '/review main' }),
    ]);
    expect(session.state.getPendingMessages().get('command')).toMatchObject({ status: 'failed' });
    session.destroy();
  });

  it('keeps a confirmed command message when acceptance arrives after its native echo', async () => {
    const session = createCloudAgentResolvedSession(createMockApi());
    await connectSession(session);
    const deliver = (streamEventType: string, data: unknown) => {
      mockWs.onmessage?.({
        data: JSON.stringify({
          eventId: 0,
          sessionId: cloudAgentSessionId,
          streamEventType,
          timestamp: new Date().toISOString(),
          data,
        }),
      } as MessageEvent);
    };
    deliver('connected', {});
    deliver('cloud.message.queued', { messageId: 'command', content: '/review main' });
    deliver('kilocode', {
      type: 'message.updated',
      properties: { info: stubUserMessage({ id: 'command', sessionID: kiloSessionId }) },
    });
    deliver('cloud.message.sent', { messageId: 'command', turnType: 'command' });
    expect(session.storage.getMessageIds()).toEqual(['command']);
    expect(session.storage.getMessageInfo('command')).not.toHaveProperty('synthetic', true);
    session.destroy();
  });

  it.each([false, true])(
    'removes only the accepted command placeholder during replay=%s',
    async replaying => {
      const session = createCloudAgentResolvedSession(createMockApi());
      await connectSession(session);
      const deliver = (streamEventType: string, data: unknown) => {
        mockWs.onmessage?.({
          data: JSON.stringify({
            eventId: 0,
            sessionId: cloudAgentSessionId,
            streamEventType,
            timestamp: new Date().toISOString(),
            data,
          }),
        } as MessageEvent);
      };
      deliver('connected', replaying ? { bootstrapPending: true } : {});
      deliver('cloud.message.queued', { messageId: 'command', content: '/review main' });
      deliver('cloud.message.queued', { messageId: 'prompt', content: '/not-a-command main' });
      if (!replaying) {
        expect(session.storage.getMessageIds()).toEqual(['command', 'prompt']);
        expect(session.state.getPendingMessages().get('command')).toEqual({ status: 'queued' });
      }
      deliver('cloud.message.sent', { messageId: 'command', turnType: 'command' });
      if (replaying) deliver('bootstrap.complete', {});
      expect(session.storage.getMessageIds()).toEqual(['prompt']);
      session.destroy();
    }
  );

  it('materializes only final delivery rows and publishes service state at bootstrap completion', async () => {
    const session = createCloudAgentResolvedSession(createMockApi());
    await connectSession(session);
    const notifications = jest.fn();
    session.state.subscribe(notifications);
    const deliver = (streamEventType: string, data: unknown) => {
      mockWs.onmessage?.({
        data: JSON.stringify({
          eventId: 0,
          sessionId: cloudAgentSessionId,
          streamEventType,
          timestamp: new Date().toISOString(),
          data,
        }),
      } as MessageEvent);
    };
    deliver('kilocode', {
      type: 'session.error',
      properties: { sessionID: kiloSessionId, error: 'Old overload' },
    });
    deliver('kilocode', {
      type: 'session.status',
      properties: { sessionID: kiloSessionId, status: { type: 'busy' } },
    });
    deliver('kilocode', {
      type: 'session.status',
      properties: { sessionID: kiloSessionId, status: { type: 'idle' } },
    });
    deliver('cloud.message.queued', { messageId: 'canceled', content: 'Old prompt' });
    deliver('cloud.message.canceled', { messageId: 'canceled' });
    deliver('connected', { bootstrapPending: true, cloudStatus: { type: 'ready' } });
    deliver('cloud.message.queued', { messageId: 'queued', content: 'Queued prompt' });
    deliver('cloud.message.queued', { messageId: 'accepted', content: 'Accepted prompt' });
    deliver('cloud.message.sent', { messageId: 'accepted' });
    deliver('cloud.message.queued', { messageId: 'failed', content: 'Failed prompt' });
    deliver('cloud.message.failed', {
      messageId: 'failed',
      reason: 'exhausted',
      error: 'Old delivery failure',
    });
    deliver('kilocode', {
      type: 'question.asked',
      properties: {
        id: 'current-question',
        sessionID: kiloSessionId,
        questions: [{ question: 'Continue?', header: 'Approval', options: [] }],
      },
    });
    expect(notifications).not.toHaveBeenCalled();
    expect(session.storage.getMessageIds()).toEqual([]);

    deliver('bootstrap.complete', {});
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(session.state.getStatus()).toEqual({ type: 'idle' });
    expect(session.storage.getMessageIds()).toHaveLength(3);
    expect(session.storage.getMessageIds()).toEqual(
      expect.arrayContaining(['queued', 'accepted', 'failed'])
    );
    expect(session.state.getPendingMessages().get('failed')).toMatchObject({ status: 'failed' });
    expect(session.state.getQuestion()?.requestId).toBe('current-question');
    deliver('kilocode', {
      type: 'session.error',
      properties: { sessionID: kiloSessionId, error: 'Live failure' },
    });
    expect(session.state.getStatus()).toEqual({ type: 'error', message: 'Live failure' });
    session.destroy();
  });

  it('replays cloud.message.queued then cloud.message.canceled to a net-empty transcript', async () => {
    const api = createMockApi();
    const session = createCloudAgentResolvedSession(api);
    await connectSession(session);

    const messageId = 'msg_queued_canceled';
    const deliver = (streamEventType: string, data: unknown) => {
      mockWs.onmessage?.({
        data: JSON.stringify({
          eventId: 1,
          executionId: null,
          sessionId: cloudAgentSessionId,
          streamEventType,
          timestamp: new Date().toISOString(),
          data,
        }),
      } as MessageEvent);
    };

    deliver('connected', {});
    deliver('cloud.message.queued', { messageId, content: 'hello' });
    expect(session.state.getPendingMessages().has(messageId)).toBe(true);
    expect(session.storage.getMessageIds()).toContain(messageId);

    deliver('cloud.message.canceled', { messageId });
    expect(session.state.getPendingMessages().has(messageId)).toBe(false);
    expect(session.storage.getMessageIds()).not.toContain(messageId);

    session.destroy();
  });
});

describe('tool part state handling', () => {
  function deliver(streamEventType: string, data: unknown): void {
    mockWs.onmessage?.({
      data: JSON.stringify({
        eventId: 0,
        sessionId: cloudAgentSessionId,
        streamEventType,
        timestamp: '2026-09-02T00:00:00.000Z',
        data,
      }),
    } as MessageEvent);
  }

  it('keeps the transcript readable when a tool part arrives with no state', async () => {
    const session = createCloudAgentResolvedSession(createMockApi());
    await connectSession(session);

    deliver('kilocode', {
      type: 'message.updated',
      properties: { info: assistantMsg('msg-1', 'msg-0', kiloSessionId) },
    });
    const unreadable = {
      id: 'part-tool',
      sessionID: kiloSessionId,
      messageID: 'msg-1',
      type: 'tool',
    };
    expect(() =>
      deliver('kilocode', {
        type: 'message.part.updated',
        properties: { part: unreadable },
      })
    ).not.toThrow();

    deliver('kilocode', {
      type: 'message.part.updated',
      properties: { part: textPart('part-text', 'msg-1', 'still rendering', kiloSessionId) },
    });

    expect(session.storage.getParts('msg-1').map(part => part.id)).toEqual(['part-text']);
    session.destroy();
  });

  it('keeps processing later events when one event throws', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = createMemoryStorage();
      const storage: SessionStorage = {
        ...base,
        upsertPart(messageId, part, eventTime) {
          if (part.id === 'part-boom') throw new Error('storage exploded');
          base.upsertPart(messageId, part, eventTime);
        },
      };
      const session = createCloudAgentSession({
        kiloSessionId,
        resolveSession: async () => ({
          type: 'cloud-agent' as const,
          kiloSessionId,
          cloudAgentSessionId,
        }),
        transport: {
          getTicket: () => 'ticket',
          api: createMockApi(),
          fetchSnapshot: () => Promise.resolve(makeSnapshot({ id: 'ses_transport-tests' })),
        },
        websocketBaseUrl: 'ws://localhost:9999',
        storage,
      });
      await connectSession(session);

      expect(() =>
        deliver('kilocode', {
          type: 'message.part.updated',
          properties: { part: textPart('part-boom', 'msg-1', 'boom', kiloSessionId) },
        })
      ).not.toThrow();
      deliver('kilocode', {
        type: 'message.part.updated',
        properties: { part: textPart('part-text', 'msg-1', 'still rendering', kiloSessionId) },
      });

      expect(session.storage.getParts('msg-1').map(part => part.id)).toEqual(['part-text']);
      expect(errorSpy).toHaveBeenCalled();
      session.destroy();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('disconnect during resolution', () => {
  it('disconnect() before resolveSession settles prevents transport from attaching', async () => {
    const api = createMockApi();
    type CloudAgentResolved = {
      type: 'cloud-agent';
      kiloSessionId: typeof kiloSessionId;
      cloudAgentSessionId: typeof cloudAgentSessionId;
    };
    let resolveSession!: (value: CloudAgentResolved) => void;
    const resolvePromise = new Promise<CloudAgentResolved>(r => {
      resolveSession = r;
    });

    const session = createCloudAgentSession({
      kiloSessionId,
      resolveSession: () => resolvePromise,
      transport: {
        getTicket: () => 'ticket',
        api,
        fetchSnapshot: () => Promise.resolve(makeSnapshot({ id: 'ses_transport-tests' })),
      },
      websocketBaseUrl: 'ws://localhost:9999',
    });

    session.connect();
    session.disconnect();

    resolveSession({ type: 'cloud-agent', kiloSessionId, cloudAgentSessionId });
    await resolvePromise;
    await new Promise(r => setTimeout(r, 0));

    // No WebSocket should have been created — the stale generation bailed out
    expect(jest.mocked(global.WebSocket).mock.calls.length).toBe(0);
    session.destroy();
  });
});

describe('workspace DO-only session transport', () => {
  const routeId = kiloId('ses_aaaaaaaaaaaaaaaaaaaaaaaaaa');
  const nativeId = 'ses_12345678901234567890123456';
  const workspaceId = cloudAgentId('workspace_12345678-1234-4234-9234-123456789abc');

  function workspaceTool(state: ToolPart['state']): ToolPart {
    return {
      id: 'prt_tool',
      sessionID: nativeId,
      messageID: 'msg_002',
      type: 'tool',
      tool: 'shell',
      callID: 'call_tool',
      state,
    };
  }

  function page(overrides: Partial<CloudSessionSnapshotPage> = {}): CloudSessionSnapshotPage {
    return {
      kind: 'success',
      info: { id: nativeId, title: 'DO transcript' },
      messages: [
        {
          info: stubUserMessage({ id: 'msg_002', sessionID: nativeId }),
          parts: [workspaceTool({ status: 'running', input: {}, time: { start: 1 } })],
        },
      ],
      nextCursor: 'older-page',
      omittedItemCount: 0,
      updateCursor: 12,
      ...overrides,
    };
  }

  function workspaceManager() {
    const store = createStore();
    const fetchSession = jest.fn(async () => {
      throw new Error('ingest metadata called');
    });
    const fetchSnapshot = jest.fn(async () => {
      throw new Error('ingest snapshot called');
    });
    const fetchSnapshotPage = jest.fn(async () => {
      throw new Error('ingest page called');
    });
    const readCachedSnapshotPage = jest.fn(
      async (): Promise<CachedSessionSnapshotPage | null> => null
    );
    const fetchCloudSession = jest.fn(async (): Promise<CloudSessionMetadata> => ({
      sessionId: workspaceId,
      kiloSessionId: routeId,
      preparedAt: 1,
      initiatedAt: 1,
      githubRepo: 'Kilo-Org/cloud',
    }));
    const fetchCloudSnapshotPage = jest.fn(
      async (
        _id: CloudAgentSessionId,
        _options: { cursor?: string; limit?: number; kiloSessionId?: string }
      ): Promise<unknown> => page()
    );
    const resolveSession = jest.fn(async (id: KiloSessionId): Promise<ResolvedSession> => ({
      type: 'cloud-agent',
      kiloSessionId: id,
      cloudAgentSessionId: workspaceId,
    }));
    const manager = createSessionManager({
      store,
      api: createMockApi(),
      fetchSession,
      fetchSnapshot,
      fetchSnapshotPage,
      fetchCloudSession,
      fetchCloudSnapshotPage,
      resolveSession,
      readCachedSnapshotPage,
      userWebConnection: createUserWebConnection(),
      getTicket: async () => 'do-ticket',
      prepare: async () => ({ cloudAgentSessionId: workspaceId, kiloSessionId: routeId }),
      initiate: jest.fn(),
      websocketBaseUrl: 'ws://localhost:9999',
    });
    return {
      manager,
      store,
      fetchSession,
      fetchSnapshot,
      fetchSnapshotPage,
      fetchCloudSession,
      fetchCloudSnapshotPage,
      readCachedSnapshotPage,
      resolveSession,
    };
  }

  function deliver(
    eventId: number,
    cursor: number,
    type: string,
    properties: Record<string, unknown>
  ) {
    mockWs.onmessage?.({
      data: JSON.stringify({
        eventId,
        cursor,
        sessionId: workspaceId,
        streamEventType: 'kilocode',
        timestamp: new Date().toISOString(),
        data: { type, properties },
      }),
    } as MessageEvent);
  }

  function sync(cursor: number, streamEventType = 'connected', bootstrapPending = false) {
    mockWs.onmessage?.({
      data: JSON.stringify({
        eventId: 0,
        cursor,
        sessionId: workspaceId,
        streamEventType,
        timestamp: new Date().toISOString(),
        data: { bootstrapPending },
      }),
    } as MessageEvent);
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('starts history beside metadata, paints it first, and consumes that read exactly once', async () => {
    const fixture = workspaceManager();
    let resolveMetadata!: (value: CloudSessionMetadata) => void;
    fixture.fetchCloudSession.mockReturnValueOnce(
      new Promise(resolve => (resolveMetadata = resolve))
    );
    try {
      const opening = fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
      expect(fixture.fetchCloudSession).toHaveBeenCalledTimes(1);
      expect(fixture.store.get(fixture.manager.atoms.messagesList).map(row => row.info.id)).toEqual(
        ['msg_002']
      );
      expect(fixture.store.get(fixture.manager.atoms.isLoading)).toBe(false);
      expect(fixture.store.get(fixture.manager.atoms.cachedTranscriptSessionId)).toBe(routeId);
      expect(fixture.store.get(fixture.manager.atoms.fetchedSessionData)).toBeNull();
      resolveMetadata({ sessionId: workspaceId, kiloSessionId: routeId });
      await opening;
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
      expect(fixture.store.get(fixture.manager.atoms.messagesList)).toHaveLength(1);
      expect(fixture.store.get(fixture.manager.atoms.cachedTranscriptSessionId)).toBeNull();
    } finally {
      fixture.manager.destroy();
    }
  });

  it.each(['NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED'])(
    'retires an early page immediately on metadata %s',
    async code => {
      const fixture = workspaceManager();
      let rejectMetadata!: (error: unknown) => void;
      fixture.fetchCloudSession.mockReturnValueOnce(
        new Promise((_, reject) => (rejectMetadata = reject))
      );
      try {
        const opening = fixture.manager.switchSession(routeId);
        await jest.advanceTimersByTimeAsync(0);
        expect(fixture.store.get(fixture.manager.atoms.messagesList)).toHaveLength(1);
        rejectMetadata({ data: { code } });
        await opening;
        await jest.advanceTimersByTimeAsync(0);
        expect(fixture.store.get(fixture.manager.atoms.messagesList)).toEqual([]);
        expect(fixture.store.get(fixture.manager.atoms.statusIndicator)?.type).toBe('error');
        expect(jest.mocked(global.WebSocket)).not.toHaveBeenCalled();
      } finally {
        fixture.manager.destroy();
      }
    }
  );

  it('keeps a page denial terminal even when metadata later succeeds', async () => {
    const fixture = workspaceManager();
    let resolveMetadata!: (value: CloudSessionMetadata) => void;
    fixture.fetchCloudSession.mockReturnValueOnce(
      new Promise(resolve => (resolveMetadata = resolve))
    );
    fixture.fetchCloudSnapshotPage.mockRejectedValueOnce({ data: { code: 'FORBIDDEN' } });
    try {
      const opening = fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.store.get(fixture.manager.atoms.isLoading)).toBe(false);
      expect(fixture.store.get(fixture.manager.atoms.statusIndicator)?.type).toBe('error');
      resolveMetadata({ sessionId: workspaceId, kiloSessionId: routeId });
      await opening;
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.store.get(fixture.manager.atoms.messagesList)).toEqual([]);
      expect(fixture.store.get(fixture.manager.atoms.fetchedSessionData)).toBeNull();
      expect(jest.mocked(global.WebSocket)).not.toHaveBeenCalled();
    } finally {
      fixture.manager.destroy();
    }
  });

  it('retries a failed prestarted read using a new history request', async () => {
    const fixture = workspaceManager();
    fixture.fetchCloudSnapshotPage.mockRejectedValueOnce(new Error('temporary history failure'));
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(500);
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(2);
      expect(fixture.store.get(fixture.manager.atoms.messagesList)).toHaveLength(1);
    } finally {
      fixture.manager.destroy();
    }
  });

  it('drops both early reads after switching away, including a same-session reopen', async () => {
    const fixture = workspaceManager();
    let resolveMetadata!: (value: CloudSessionMetadata) => void;
    let resolvePage!: (value: CloudSessionSnapshotPage) => void;
    fixture.fetchCloudSession.mockReturnValueOnce(
      new Promise(resolve => {
        resolveMetadata = resolve;
      })
    );
    fixture.fetchCloudSnapshotPage.mockReturnValueOnce(
      new Promise(resolve => {
        resolvePage = resolve;
      })
    );
    try {
      const stale = fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      resolveMetadata({ sessionId: workspaceId, kiloSessionId: routeId, title: 'stale' });
      resolvePage(
        page({
          messages: [
            { info: stubUserMessage({ id: 'msg_stale', sessionID: nativeId }), parts: [] },
          ],
        })
      );
      await stale;
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.store.get(fixture.manager.atoms.messagesList).map(row => row.info.id)).toEqual(
        ['msg_002']
      );
      expect(fixture.store.get(fixture.manager.atoms.fetchedSessionData)?.title).not.toBe('stale');
    } finally {
      fixture.manager.destroy();
    }
  });

  it('does not rewind older-page pagination when the early page is replayed after metadata', async () => {
    const fixture = workspaceManager();
    let resolveMetadata!: (value: CloudSessionMetadata) => void;
    fixture.fetchCloudSession.mockReturnValueOnce(
      new Promise(resolve => {
        resolveMetadata = resolve;
      })
    );
    fixture.fetchCloudSnapshotPage.mockResolvedValueOnce(page()).mockResolvedValueOnce(
      page({
        nextCursor: null,
        messages: [{ info: stubUserMessage({ id: 'msg_001', sessionID: nativeId }), parts: [] }],
      })
    );
    try {
      const opening = fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      await fixture.manager.loadOlderMessages();
      expect(fixture.store.get(fixture.manager.atoms.hasOlderMessages)).toBe(false);
      resolveMetadata({ sessionId: workspaceId, kiloSessionId: routeId });
      await opening;
      await jest.advanceTimersByTimeAsync(0);
      await fixture.manager.loadOlderMessages();
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(2);
      expect(fixture.store.get(fixture.manager.atoms.hasOlderMessages)).toBe(false);
      expect(fixture.store.get(fixture.manager.atoms.messagesList)).toHaveLength(2);
    } finally {
      fixture.manager.destroy();
    }
  });

  it('restores an older failed prompt before the newer native turn from the DO page', async () => {
    const { manager, store, fetchCloudSnapshotPage } = workspaceManager();
    fetchCloudSnapshotPage.mockResolvedValueOnce(
      page({
        info: { id: routeId },
        messages: [
          {
            info: stubUserMessage({ id: 'msg_retry', sessionID: routeId, time: { created: 200 } }),
            parts: [],
          },
          {
            info: {
              ...assistantMsg('msg_answer', 'msg_retry', routeId),
              role: 'assistant',
              time: { created: 300, completed: 400 },
            },
            parts: [],
          },
        ],
        nextCursor: null,
      })
    );
    const send = (streamEventType: string, data: Record<string, unknown>) => {
      mockWs.onmessage?.({
        data: JSON.stringify({
          eventId: 0,
          sessionId: workspaceId,
          streamEventType,
          timestamp: new Date(100).toISOString(),
          data,
        }),
      } as MessageEvent);
    };
    try {
      await manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      mockWs.onopen?.(new Event('open'));
      send('cloud.message.queued', { messageId: 'msg_failed', content: 'Fix the message order' });
      send('cloud.message.failed', {
        messageId: 'msg_failed',
        reason: 'billing_unavailable',
        error: 'Billing is temporarily unavailable',
        delivery: 'queued',
        accepted: false,
      });
      sync(12, 'connected', true);
      sync(12, 'bootstrap.complete');

      expect(store.get(manager.atoms.messagesList).map(message => message.info.id)).toEqual([
        'msg_failed',
        'msg_retry',
        'msg_answer',
      ]);
      expect(store.get(manager.atoms.pendingMessages).get('msg_failed')?.status).toBe('failed');
    } finally {
      manager.destroy();
    }
  });

  it('retains an orphan environment step snapshot when bootstrap repeats its event id and cursor', async () => {
    const { manager, store } = workspaceManager();
    const base = {
      version: 2,
      attemptId: 'attempt-1',
      triggerMessageId: 'msg_002',
      step: 'environment_snapshot',
      message: 'Preparation snapshot',
    };
    const stepSnapshot = {
      id: 'phase:environment_snapshot',
      key: 'environment_snapshot',
      kind: 'phase',
      label: 'Environment snapshot',
      status: 'completed',
      startedAt: 1_100,
      completedAt: 1_500,
      revision: 3,
      latestDetail: 'Environment restored',
    };
    const step = {
      ...base,
      action: 'step_snapshot',
      revision: 3,
      timestamp: 1_500,
      stepId: stepSnapshot.id,
      stepSnapshot,
    };
    const send = (eventId: number, cursor: number, data: Record<string, unknown>) => {
      mockWs.onmessage?.({
        data: JSON.stringify({
          eventId,
          cursor,
          sessionId: workspaceId,
          streamEventType: 'preparing',
          timestamp: '2026-11-06T11:00:00.000Z',
          data,
        }),
      } as MessageEvent);
    };
    try {
      await manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      mockWs.onopen?.(new Event('open'));
      send(21, 13, step);
      send(20, 14, {
        ...base,
        action: 'attempt_snapshot',
        revision: 4,
        timestamp: 2_000,
        attempt: {
          id: base.attemptId,
          triggerMessageId: base.triggerMessageId,
          status: 'completed',
          startedAt: 1_000,
          completedAt: 2_000,
          revision: 4,
        },
      });
      sync(14, 'connected', true);
      send(21, 13, step);
      sync(14, 'bootstrap.complete');
      expect(store.get(manager.atoms.preparationAttempts)).toMatchObject([
        { id: base.attemptId, status: 'completed', steps: [stepSnapshot] },
      ]);
    } finally {
      manager.destroy();
    }
  });

  it('paints Cloud Agent cache before deferred resolution and metadata, then reconciles the live DO page', async () => {
    const fixture = workspaceManager();
    const { manager, store } = fixture;
    let resolveRoute!: (value: ResolvedSession) => void;
    let resolveMetadata!: (value: CloudSessionMetadata) => void;
    let resolveLive!: (value: CloudSessionSnapshotPage) => void;
    fixture.resolveSession.mockReturnValueOnce(new Promise(resolve => (resolveRoute = resolve)));
    fixture.fetchCloudSession.mockReturnValueOnce(
      new Promise(resolve => (resolveMetadata = resolve))
    );
    fixture.fetchCloudSnapshotPage.mockReturnValueOnce(
      new Promise(resolve => (resolveLive = resolve))
    );
    fixture.readCachedSnapshotPage.mockResolvedValueOnce({
      info: { id: routeId },
      messages: [{ info: stubUserMessage({ id: 'msg_002', sessionID: routeId }), parts: [] }],
      nextCursor: null,
      omittedItemCount: 0,
    });
    try {
      const opening = manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.readCachedSnapshotPage).toHaveBeenCalledWith(routeId);
      expect(store.get(manager.atoms.messagesList).map(item => item.info.id)).toEqual(['msg_002']);
      expect(store.get(manager.atoms.isLoading)).toBe(false);
      expect(store.get(manager.atoms.isRefreshingCachedTranscript)).toBe(true);
      expect(store.get(manager.atoms.fetchedSessionData)).toBeNull();
      resolveRoute({
        type: 'cloud-agent',
        kiloSessionId: routeId,
        cloudAgentSessionId: workspaceId,
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.fetchCloudSession).toHaveBeenCalledWith(workspaceId);
      expect(fixture.fetchSession).not.toHaveBeenCalled();
      resolveMetadata({
        sessionId: workspaceId,
        kiloSessionId: routeId,
        title: 'Authoritative title',
      });
      await opening;
      await jest.advanceTimersByTimeAsync(0);
      expect(store.get(manager.atoms.fetchedSessionData)?.title).toBe('Authoritative title');
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledWith(workspaceId, {});
      resolveLive(page());
      await jest.advanceTimersByTimeAsync(0);
      expect(store.get(manager.atoms.messagesList)[0]?.parts).toEqual(page().messages[0].parts);
      expect(store.get(manager.atoms.isRefreshingCachedTranscript)).toBe(false);
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      manager.destroy();
    }
  });

  it('loads initial metadata and older pages only from the DO without an upfront ingest read', async () => {
    const fixture = workspaceManager();
    const { manager, store, fetchCloudSnapshotPage } = fixture;
    fetchCloudSnapshotPage.mockResolvedValueOnce(page()).mockResolvedValueOnce(
      page({
        messages: [
          {
            info: stubUserMessage({ id: 'msg_001', sessionID: nativeId }),
            parts: [],
          },
        ],
        nextCursor: null,
        updateCursor: 15,
      })
    );
    try {
      await manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.resolveSession).toHaveBeenCalledTimes(1);
      expect(fixture.fetchCloudSession).toHaveBeenCalledWith(workspaceId);
      expect(fetchCloudSnapshotPage).toHaveBeenNthCalledWith(1, workspaceId, {});
      expect(store.get(manager.atoms.messagesList).map(message => message.info.id)).toEqual([
        'msg_002',
      ]);
      expect(store.get(manager.atoms.fetchedSessionData)).toMatchObject({
        title: 'DO transcript',
        repository: 'Kilo-Org/cloud',
      });

      await manager.loadOlderMessages();
      expect(fetchCloudSnapshotPage).toHaveBeenNthCalledWith(2, workspaceId, {
        cursor: 'older-page',
      });
      expect(store.get(manager.atoms.messagesList).map(message => message.info.id)).toEqual([
        'msg_001',
        'msg_002',
      ]);
      expect(store.get(manager.atoms.hasOlderMessages)).toBe(false);
      expect(fixture.fetchSession).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
      expect(fixture.readCachedSnapshotPage).toHaveBeenCalledWith(routeId);
    } finally {
      manager.destroy();
    }
  });

  it('rejects a late cached page from an older same-session Cloud Agent open', async () => {
    const fixture = workspaceManager();
    const { manager, store } = fixture;
    let resolveCache!: (value: CachedSessionSnapshotPage) => void;
    let resolveMetadata!: (value: CloudSessionMetadata) => void;
    fixture.readCachedSnapshotPage.mockReturnValueOnce(
      new Promise(resolve => (resolveCache = resolve))
    );
    fixture.fetchCloudSession.mockReturnValueOnce(
      new Promise(resolve => (resolveMetadata = resolve))
    );
    try {
      const staleOpen = manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      await manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      resolveCache({
        info: { id: routeId },
        messages: [{ info: stubUserMessage({ id: 'msg_stale', sessionID: routeId }), parts: [] }],
        nextCursor: null,
        omittedItemCount: 0,
      });
      resolveMetadata({ sessionId: workspaceId, kiloSessionId: routeId, title: 'Stale title' });
      await staleOpen;
      await jest.advanceTimersByTimeAsync(0);
      expect(store.get(manager.atoms.messagesList).map(item => item.info.id)).toEqual(['msg_002']);
      expect(store.get(manager.atoms.fetchedSessionData)?.title).toBe('DO transcript');
      expect(fixture.fetchSession).not.toHaveBeenCalled();
    } finally {
      manager.destroy();
    }
  });

  it('rejects a cached page with the wrong native session identity on Cloud Agent open', async () => {
    const fixture = workspaceManager();
    const { manager, store } = fixture;
    let resolveMetadata!: (value: CloudSessionMetadata) => void;
    fixture.fetchCloudSession.mockReturnValueOnce(
      new Promise(resolve => (resolveMetadata = resolve))
    );
    let resolvePage!: (value: CloudSessionSnapshotPage) => void;
    fixture.fetchCloudSnapshotPage.mockReturnValueOnce(
      new Promise(resolve => (resolvePage = resolve))
    );
    fixture.readCachedSnapshotPage.mockResolvedValueOnce({
      info: { id: 'ses_foreign' },
      messages: [
        { info: stubUserMessage({ id: 'msg_foreign', sessionID: 'ses_foreign' }), parts: [] },
      ],
      nextCursor: null,
      omittedItemCount: 0,
    });
    try {
      const opening = manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(store.get(manager.atoms.messagesList)).toEqual([]);
      expect(store.get(manager.atoms.cachedTranscriptSessionId)).toBeNull();
      resolvePage(page());
      resolveMetadata({ sessionId: workspaceId, kiloSessionId: routeId });
      await opening;
      await jest.advanceTimersByTimeAsync(0);
      expect(store.get(manager.atoms.messagesList).map(item => item.info.id)).toEqual(['msg_002']);
    } finally {
      manager.destroy();
    }
  });

  it('keeps delayed tool updates over older snapshots and reconnects from sync cursors, not event ids', async () => {
    const fixture = workspaceManager();
    const { manager, store, fetchCloudSnapshotPage } = fixture;
    let resolveOlder!: (value: CloudSessionSnapshotPage) => void;
    const olderPage = new Promise<CloudSessionSnapshotPage>(resolve => {
      resolveOlder = resolve;
    });
    fetchCloudSnapshotPage.mockResolvedValueOnce(page()).mockImplementationOnce(() => olderPage);
    try {
      await manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      const initialUrl = new URL(String(jest.mocked(global.WebSocket).mock.calls[0]?.[0]));
      expect(initialUrl.searchParams.get('afterCursor')).toBe('12');
      expect(initialUrl.searchParams.has('fromId')).toBe(false);
      mockWs.onopen?.(new Event('open'));
      sync(12);

      const loadingOlder = manager.loadOlderMessages();
      const completed = workspaceTool({
        status: 'completed',
        input: { command: 'new' },
        output: 'live result',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      });
      deliver(2, 20, 'message.part.updated', { part: completed });
      resolveOlder(page({ updateCursor: 15, nextCursor: null }));
      await loadingOlder;
      expect(store.get(manager.atoms.messagesList)[0]?.parts[0]).toEqual(completed);

      sync(100);
      mockWs.onclose?.({ code: 1006, reason: 'test reconnect', wasClean: false } as CloseEvent);
      await jest.advanceTimersByTimeAsync(2500);
      const reconnectUrl = new URL(String(jest.mocked(global.WebSocket).mock.calls.at(-1)?.[0]));
      expect(reconnectUrl.searchParams.get('afterCursor')).toBe('100');
      expect(reconnectUrl.searchParams.has('fromId')).toBe(false);
      mockWs.onopen?.(new Event('open'));

      const delayed = {
        ...completed,
        state: { ...completed.state, input: { command: 'filled later' } },
      };
      deliver(2, 32, 'message.part.updated', { part: delayed });
      deliver(2, 31, 'message.part.updated', { part: completed });
      expect(store.get(manager.atoms.messagesList)[0]?.parts[0]).toEqual(delayed);
      expect(fetchCloudSnapshotPage).toHaveBeenCalledTimes(2);
      expect(fixture.fetchSession).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      manager.destroy();
    }
  });

  it('recovers a failed DO page read without losing live updates or the older-page cursor', async () => {
    const fixture = workspaceManager();
    const { manager, store, fetchCloudSnapshotPage } = fixture;
    fetchCloudSnapshotPage.mockRejectedValueOnce(new Error('DO temporarily unavailable'));
    try {
      await manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      const initialUrl = new URL(String(jest.mocked(global.WebSocket).mock.calls[0]?.[0]));
      expect(initialUrl.searchParams.get('afterCursor')).toBe('0');
      mockWs.onopen?.(new Event('open'));
      sync(12);

      const completed = workspaceTool({
        status: 'completed',
        input: { command: 'live command' },
        output: 'live result',
        title: 'shell',
        metadata: {},
        time: { start: 1, end: 2 },
      });
      deliver(2, 20, 'message.part.updated', { part: completed });
      await jest.advanceTimersByTimeAsync(500);

      expect(fetchCloudSnapshotPage).toHaveBeenCalledTimes(2);
      expect(store.get(manager.atoms.messagesList)[0]?.parts[0]).toEqual(completed);
      expect(store.get(manager.atoms.hasOlderMessages)).toBe(true);

      fetchCloudSnapshotPage.mockResolvedValueOnce(page({ messages: [], nextCursor: null }));
      await manager.loadOlderMessages();
      expect(fetchCloudSnapshotPage).toHaveBeenLastCalledWith(workspaceId, {
        cursor: 'older-page',
      });
      expect(store.get(manager.atoms.messagesList)[0]?.parts[0]).toEqual(completed);
      expect(fixture.fetchSession).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
      expect(fixture.readCachedSnapshotPage).toHaveBeenCalledTimes(1);
      expect(fixture.readCachedSnapshotPage).toHaveBeenCalledWith(routeId);
    } finally {
      manager.destroy();
    }
  });

  it('bounds failed DO page retries while keeping the live stream connected', async () => {
    const fixture = workspaceManager();
    fixture.fetchCloudSnapshotPage.mockRejectedValue(new Error('DO temporarily unavailable'));
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.mocked(global.WebSocket)).toHaveBeenCalledTimes(1);
      mockWs.onopen?.(new Event('open'));
      sync(12);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(4);
      expect(jest.mocked(global.WebSocket)).toHaveBeenCalledTimes(1);
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      fixture.manager.destroy();
    }
  });

  it('cancels a pending DO history retry when its session is destroyed', async () => {
    const fixture = workspaceManager();
    fixture.fetchCloudSnapshotPage.mockRejectedValue(new Error('DO temporarily unavailable'));
    await fixture.manager.switchSession(routeId);
    await jest.advanceTimersByTimeAsync(0);
    fixture.manager.destroy();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
  });

  it('bounds recent wire versions across a long stream and resumes safely after eviction', async () => {
    const fixture = workspaceManager();
    let eventMap: Map<number, number> | undefined;
    const part = {
      id: 'prt_text',
      messageID: 'msg_002',
      sessionID: nativeId,
      type: 'text' as const,
      text: 'initial',
    };
    fixture.fetchCloudSnapshotPage.mockResolvedValue(
      page({
        messages: [
          { info: stubUserMessage({ id: part.messageID, sessionID: nativeId }), parts: [part] },
        ],
      })
    );
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      mockWs.onopen?.(new Event('open'));
      sync(12);
      const mapSet = jest.spyOn(Map.prototype, 'set');
      try {
        for (let i = 0; i < 4096; i++) {
          deliver(1000 + i, 13 + i, 'unrecognized.event', {});
        }
        const eventMapIndex = mapSet.mock.calls.findIndex(([key]) => key === 1000);
        eventMap = mapSet.mock.contexts[eventMapIndex];
        expect(eventMap).toBeInstanceOf(Map);
        expect(eventMap?.size).toBe(2048);
        expect(eventMap?.has(1000)).toBe(false);
      } finally {
        mapSet.mockRestore();
      }
      deliver(1, 4109, 'message.part.updated', { part: { ...part, text: 'latest' } });
      for (let i = 0; i < 2048; i++) {
        deliver(10000 + i, 4110 + i, 'unrecognized.event', {});
      }
      mockWs.onclose?.({ code: 1006, reason: 'reconnect', wasClean: false } as CloseEvent);
      await jest.advanceTimersByTimeAsync(2500);
      const url = new URL(String(jest.mocked(global.WebSocket).mock.calls.at(-1)?.[0]));
      expect(url.searchParams.get('afterCursor')).toBe('6157');
      mockWs.onopen?.(new Event('open'));
      sync(6157);
      deliver(1, 4108, 'message.part.updated', { part });
      const delta = {
        sessionID: nativeId,
        messageID: part.messageID,
        partID: part.id,
        field: 'text',
        delta: ' once',
      };
      deliver(2, 6158, 'message.part.delta', delta);
      deliver(2, 6158, 'message.part.delta', delta);
      expect(fixture.store.get(fixture.manager.atoms.messagesList)[0]?.parts).toEqual([
        { ...part, text: 'latest once' },
      ]);
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
    } finally {
      fixture.manager.destroy();
    }
    expect(eventMap?.size).toBe(0);
  });

  it.each(['12345678-1234-4234-9234-123456789abc', undefined])(
    'preserves workspace environment %p through metadata loading',
    async environmentId => {
      const fixture = workspaceManager();
      fixture.fetchCloudSession.mockResolvedValue({
        sessionId: workspaceId,
        preparedAt: 1,
        initiatedAt: 1,
        githubRepo: 'Kilo-Org/cloud',
        upstreamBranch: 'main',
        environmentId,
      });
      try {
        await fixture.manager.switchSession(routeId);
        await jest.advanceTimersByTimeAsync(0);
        expect(fixture.store.get(fixture.manager.atoms.fetchedSessionData)).toMatchObject({
          repository: 'Kilo-Org/cloud',
          gitBranch: 'main',
          environmentId: environmentId ?? null,
        });
        expect(fixture.fetchSession).not.toHaveBeenCalled();
      } finally {
        fixture.manager.destroy();
      }
    }
  );

  it('preserves DO metadata PR, spend, origin and profile without catalog runtime hydration', async () => {
    const fixture = workspaceManager();
    const associatedPr = {
      url: 'https://github.com/Kilo-Org/cloud/pull/42',
      number: 42,
      state: 'open' as const,
      title: 'Preserve metadata',
      headSha: 'a'.repeat(40),
      lastSyncedAt: '2026-10-19T21:00:00.000Z',
      platform: 'github',
      reviewDecision: 'approved' as const,
      reviewDecisionPending: false,
    };
    fixture.fetchCloudSession.mockResolvedValue({
      sessionId: workspaceId,
      preparedAt: 1,
      initiatedAt: 1,
      associatedPr,
      totalCostMicrodollars: 350_000,
      createdOnPlatform: 'extension',
      profileId: 'profile-1',
    });
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(fixture.store.get(fixture.manager.atoms.fetchedSessionData)).toMatchObject({
        associatedPr,
        totalCostMicrodollars: 350_000,
        createdOnPlatform: 'extension',
        profileId: 'profile-1',
      });
      expect(fixture.fetchSession).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      fixture.manager.destroy();
    }
  });

  it('keeps all-root spend from native pages without substituting a child total or a page sum', async () => {
    const fixture = workspaceManager();
    const childId = kiloId('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb');
    fixture.fetchCloudSnapshotPage.mockImplementation(async (_id, options) =>
      options.kiloSessionId
        ? page({
            info: { id: childId, parentID: nativeId },
            messages: [],
            totalCostMicrodollars: 999_000_000,
            nextCursor: null,
          })
        : page({
            messages: [],
            totalCostMicrodollars: options.cursor ? 275_000 : 125_000,
            nextCursor: options.cursor ? null : 'root-older',
          })
    );
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      expect(
        fixture.store.get(fixture.manager.atoms.fetchedSessionData)?.totalCostMicrodollars
      ).toBe(125_000);
      await fixture.manager.hydrateChildSession(childId);
      expect(
        fixture.store.get(fixture.manager.atoms.fetchedSessionData)?.totalCostMicrodollars
      ).toBe(125_000);
      await fixture.manager.loadOlderMessages();
      expect(
        fixture.store.get(fixture.manager.atoms.fetchedSessionData)?.totalCostMicrodollars
      ).toBe(275_000);
      expect(fixture.store.get(fixture.manager.atoms.messagesList)).toEqual([]);
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      fixture.manager.destroy();
    }
  });

  it('hydrates and pages native children through the active root DO without child catalog resolution', async () => {
    const fixture = workspaceManager();
    const childId = kiloId('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb');
    fixture.fetchCloudSnapshotPage.mockImplementation(async (_id, options) =>
      options.kiloSessionId === childId
        ? page({
            info: { id: childId, parentID: nativeId, title: 'Child title' },
            messages: [
              {
                info: stubUserMessage({
                  id: options.cursor ? 'msg_child_001' : 'msg_child_002',
                  sessionID: childId,
                }),
                parts: [],
              },
            ],
            nextCursor: options.cursor ? null : 'child-older',
          })
        : page()
    );
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      await fixture.manager.hydrateChildSession(childId);
      await fixture.manager.loadOlderChildMessages(childId);
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenNthCalledWith(1, workspaceId, {});
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenNthCalledWith(2, workspaceId, {
        kiloSessionId: childId,
      });
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenNthCalledWith(3, workspaceId, {
        kiloSessionId: childId,
        cursor: 'child-older',
      });
      expect(
        fixture.store
          .get(fixture.manager.atoms.childMessages)(childId)
          .map(message => message.info.id)
      ).toEqual(['msg_child_001', 'msg_child_002']);
      expect(fixture.store.get(fixture.manager.atoms.hasOlderMessages)).toBe(true);
      expect(fixture.store.get(fixture.manager.atoms.fetchedSessionData)?.title).toBe(
        'DO transcript'
      );
      expect(fixture.resolveSession).toHaveBeenCalledTimes(1);
      expect(fixture.fetchSession).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      fixture.manager.destroy();
    }
  });

  it('rejects a mismatched native child page instead of resolving another DO or falling back to ingest', async () => {
    const fixture = workspaceManager();
    const childId = kiloId('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb');
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      await fixture.manager.hydrateChildSession(childId);
      expect(fixture.store.get(fixture.manager.atoms.childSessionHydrationState)(childId)).toEqual({
        status: 'error',
        kind: 'invalid_data',
        message: 'Session history is unavailable',
      });
      expect(fixture.store.get(fixture.manager.atoms.childMessages)(childId)).toEqual([]);
      expect(fixture.resolveSession).toHaveBeenCalledTimes(1);
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      fixture.manager.destroy();
    }
  });

  it.each([
    ['too_large', 'Session history too large to load'],
    ['invalid_data', 'Session history is unavailable'],
  ] as const)(
    'stores the %s kind when the child hook reports that typed failure itself',
    async (kind, message) => {
      const fixture = workspaceManager();
      const childId = kiloId('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb');
      fixture.fetchCloudSnapshotPage.mockImplementation(async (_id, options) =>
        options.kiloSessionId === childId ? { kind, message } : page()
      );
      try {
        await fixture.manager.switchSession(routeId);
        await jest.advanceTimersByTimeAsync(0);
        await fixture.manager.hydrateChildSession(childId);
        // The hook's own typed failure is terminal history, not a shape error
        // and not a reconnection: its kind and canonical copy reach the state.
        expect(
          fixture.store.get(fixture.manager.atoms.childSessionHydrationState)(childId)
        ).toEqual({
          status: 'error',
          kind,
          message: sessionSnapshotFailureMessage(kind).message,
        });
        expect(fixture.store.get(fixture.manager.atoms.childMessages)(childId)).toEqual([]);
        // A terminal first-page failure ends the read: no retry chain follows.
        expect(
          fixture.fetchCloudSnapshotPage.mock.calls.filter(
            ([, options]) => options.kiloSessionId === childId
          )
        ).toHaveLength(1);
      } finally {
        fixture.manager.destroy();
      }
    }
  );

  it('classifies a typed failure the root page hook returns as terminal history', async () => {
    const fixture = workspaceManager();
    fixture.fetchCloudSnapshotPage.mockResolvedValue({ kind: 'too_large', message: 'hook copy' });
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      // The kind the hook reported reaches the manager, and the canonical copy
      // replaces the hook's own text.
      expect(fixture.store.get(fixture.manager.atoms.failedHistoryKind)).toEqual({
        kind: 'too_large',
      });
      expect(fixture.store.get(fixture.manager.atoms.error)).toBe(
        'Session history too large to load'
      );
      // Terminal: the root read is not retried.
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
    } finally {
      fixture.manager.destroy();
    }
  });

  it('ends child paging on a later page the schema cannot parse', async () => {
    const fixture = workspaceManager();
    const childId = kiloId('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb');
    fixture.fetchCloudSnapshotPage.mockImplementation(async (_id, options) => {
      if (options.kiloSessionId !== childId) return page();
      if (options.cursor === undefined) {
        return page({
          info: { id: childId, parentID: nativeId, title: 'Child title' },
          messages: [
            { info: stubUserMessage({ id: 'msg_child_001', sessionID: childId }), parts: [] },
          ],
          nextCursor: 'child-older',
        });
      }
      return {
        kind: 'success',
        info: { id: childId },
        messages: 'nope',
      } as unknown as CloudSessionSnapshotPage;
    });
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      await fixture.manager.hydrateChildSession(childId);
      await fixture.manager.loadOlderChildMessages(childId);
      expect(fixture.store.get(fixture.manager.atoms.childSessionHydrationState)(childId)).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: { kind: 'invalid_data' },
        omittedItemCount: 0,
      });
      expect(fixture.store.get(fixture.manager.atoms.hasOlderMessages)).toBe(true);
      expect(fixture.store.get(fixture.manager.atoms.olderMessagesError)).toBeNull();
      expect(fixture.store.get(fixture.manager.atoms.isLoadingOlderMessages)).toBe(false);
      expect(
        fixture.fetchCloudSnapshotPage.mock.calls.filter(
          ([, options]) => options.cursor === 'child-older'
        )
      ).toHaveLength(1);
      await fixture.manager.loadOlderChildMessages(childId);
      expect(
        fixture.fetchCloudSnapshotPage.mock.calls.filter(
          ([, options]) => options.cursor === 'child-older'
        )
      ).toHaveLength(1);
    } finally {
      fixture.manager.destroy();
    }
  });

  it('ends child paging on a later page that belongs to another session', async () => {
    const fixture = workspaceManager();
    const childId = kiloId('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb');
    fixture.fetchCloudSnapshotPage.mockImplementation(async (_id, options) => {
      if (options.kiloSessionId !== childId) return page();
      if (options.cursor === undefined) {
        return page({
          info: { id: childId, parentID: nativeId, title: 'Child title' },
          messages: [
            { info: stubUserMessage({ id: 'msg_child_001', sessionID: childId }), parts: [] },
          ],
          nextCursor: 'child-older',
        });
      }
      return page({
        info: { id: kiloId('ses_cccccccccccccccccccccccccc'), parentID: nativeId },
        messages: [],
        nextCursor: null,
      });
    });
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      await fixture.manager.hydrateChildSession(childId);
      await fixture.manager.loadOlderChildMessages(childId);
      expect(fixture.store.get(fixture.manager.atoms.childSessionHydrationState)(childId)).toEqual({
        status: 'ready',
        cursor: null,
        hasOlder: false,
        isLoadingOlder: false,
        olderError: { kind: 'invalid_data' },
        omittedItemCount: 0,
      });
      expect(fixture.store.get(fixture.manager.atoms.hasOlderMessages)).toBe(true);
      expect(fixture.store.get(fixture.manager.atoms.olderMessagesError)).toBeNull();
      expect(fixture.store.get(fixture.manager.atoms.isLoadingOlderMessages)).toBe(false);
      expect(
        fixture.fetchCloudSnapshotPage.mock.calls.filter(
          ([, options]) => options.cursor === 'child-older'
        )
      ).toHaveLength(1);
      await fixture.manager.loadOlderChildMessages(childId);
      expect(
        fixture.fetchCloudSnapshotPage.mock.calls.filter(
          ([, options]) => options.cursor === 'child-older'
        )
      ).toHaveLength(1);
    } finally {
      fixture.manager.destroy();
    }
  });

  it.each(['text', 'reasoning'] as const)(
    'preserves versioned textless %s wire updates but accepts an explicit empty string',
    async type => {
      const fixture = workspaceManager();
      const part = {
        id: 'prt_text',
        messageID: 'msg_002',
        sessionID: nativeId,
        type,
        text: 'streamed',
        time: { start: 1, end: 2 },
      };
      fixture.fetchCloudSnapshotPage.mockResolvedValue(
        page({
          messages: [
            { info: stubUserMessage({ id: 'msg_002', sessionID: nativeId }), parts: [part] },
          ],
        })
      );
      try {
        await fixture.manager.switchSession(routeId);
        await jest.advanceTimersByTimeAsync(0);
        mockWs.onopen?.(new Event('open'));
        sync(12);
        deliver(1, 13, 'message.part.delta', {
          sessionID: nativeId,
          messageID: part.messageID,
          partID: part.id,
          field: 'text',
          delta: ' delta',
        });
        const textless = {
          id: part.id,
          messageID: part.messageID,
          sessionID: nativeId,
          type,
          time: { start: 1, end: 4 },
        };
        deliver(2, 14, 'message.part.updated', { part: textless });
        expect(fixture.store.get(fixture.manager.atoms.messagesList)[0]?.parts).toEqual([
          { ...textless, text: 'streamed delta' },
        ]);
        deliver(2, 15, 'message.part.updated', { part: { ...textless, text: null } });
        expect(fixture.store.get(fixture.manager.atoms.messagesList)[0]?.parts).toEqual([
          { ...textless, text: 'streamed delta' },
        ]);
        deliver(2, 16, 'message.part.updated', { part: { ...textless, text: 42 } });
        expect(fixture.store.get(fixture.manager.atoms.messagesList)[0]?.parts).toEqual([
          { ...textless, text: 'streamed delta' },
        ]);
        deliver(2, 17, 'message.part.updated', { part: { ...textless, text: '' } });
        expect(fixture.store.get(fixture.manager.atoms.messagesList)[0]?.parts).toEqual([
          { ...textless, text: '' },
        ]);
      } finally {
        fixture.manager.destroy();
      }
    }
  );

  it.each(['kilocode', 'autocommit_completed'])(
    'normalizes %s ancillary commits and connected root status at or before the page watermark',
    async streamEventType => {
      const fixture = workspaceManager();
      const commitHash = 'a'.repeat(40);
      const committedAt = '2026-10-19T21:00:00.000Z';
      const commit = {
        messageId: 'msg_assistant',
        userMessageId: 'msg_user',
        success: true,
        commitHash,
        commitMessage: 'Persisted commit',
        committedAt,
        pushStatus: 'pushed',
      };
      try {
        await fixture.manager.switchSession(routeId);
        await jest.advanceTimersByTimeAsync(0);
        mockWs.onopen?.(new Event('open'));
        deliver(100, 20, 'unrecognized.event', {});
        mockWs.onmessage?.({
          data: JSON.stringify({
            eventId: 3,
            cursor: 4,
            sessionId: workspaceId,
            streamEventType,
            timestamp: committedAt,
            data:
              streamEventType === 'kilocode'
                ? {
                    type: 'autocommit_completed',
                    event: 'autocommit_completed',
                    properties: commit,
                  }
                : commit,
          }),
        } as MessageEvent);
        mockWs.onmessage?.({
          data: JSON.stringify({
            eventId: 0,
            cursor: 12,
            sessionId: workspaceId,
            streamEventType: 'connected',
            timestamp: committedAt,
            data: {
              bootstrapPending: true,
              sessionStatus: { type: 'retry', attempt: 2, message: 'Restored retry', next: 42 },
            },
          }),
        } as MessageEvent);
        sync(12, 'bootstrap.complete');
        expect(fixture.store.get(fixture.manager.atoms.commits)).toMatchObject([
          { commitHash, commitMessage: 'Persisted commit', committedAt, timestamp: committedAt },
        ]);
        expect(fixture.store.get(fixture.manager.atoms.activity)).toMatchObject({
          type: 'retrying',
          attempt: 2,
          message: 'Restored retry',
        });
        expect(fixture.store.get(fixture.manager.atoms.messagesList)).toHaveLength(1);
        expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
        expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
        expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
      } finally {
        fixture.manager.destroy();
      }
    }
  );

  it('uses bootstrap cursors for empty snapshots and never falls back to ingest on reconnect', async () => {
    const fixture = workspaceManager();
    fixture.fetchCloudSnapshotPage.mockResolvedValue(
      page({ messages: [], nextCursor: null, updateCursor: 0 })
    );
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      mockWs.onopen?.(new Event('open'));
      sync(41);
      sync(47, 'bootstrap.complete');
      mockWs.onclose?.({ code: 1006, reason: 'empty reconnect', wasClean: false } as CloseEvent);
      await jest.advanceTimersByTimeAsync(2500);
      mockWs.onopen?.(new Event('open'));
      const url = new URL(String(jest.mocked(global.WebSocket).mock.calls.at(-1)?.[0]));
      expect(url.searchParams.get('afterCursor')).toBe('47');
      expect(fixture.fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
      expect(fixture.fetchSnapshot).not.toHaveBeenCalled();
      expect(fixture.fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      fixture.manager.destroy();
    }
  });

  it('does not overwrite snapshot session info with an older replayed metadata row', async () => {
    const fixture = workspaceManager();
    const model = { id: 'snapshot-model', providerID: 'provider' };
    fixture.fetchCloudSnapshotPage.mockResolvedValue(
      page({ info: { id: nativeId, model, title: 'Snapshot title' } })
    );
    try {
      await fixture.manager.switchSession(routeId);
      await jest.advanceTimersByTimeAsync(0);
      mockWs.onopen?.(new Event('open'));
      sync(12);
      deliver(4, 8, 'session.updated', {
        info: { id: nativeId, model: { id: 'old', providerID: 'provider' }, title: 'Old title' },
      });
      expect(fixture.store.get(fixture.manager.atoms.sessionInfo)?.model).toEqual(model);
      expect(fixture.store.get(fixture.manager.atoms.fetchedSessionData)?.title).toBe(
        'Snapshot title'
      );
      deliver(4, 20, 'session.updated', {
        info: { id: nativeId, model: { id: 'live', providerID: 'provider' }, title: 'Live title' },
      });
      expect(fixture.store.get(fixture.manager.atoms.sessionInfo)?.model?.id).toBe('live');
      deliver(5, 21, 'session.created', {
        info: { id: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb', parentID: nativeId, title: 'Child title' },
      });
      expect(fixture.store.get(fixture.manager.atoms.fetchedSessionData)?.title).toBe('Live title');
    } finally {
      fixture.manager.destroy();
    }
  });

  it('fails closed when a workspace has no DO page callback instead of using the generic ingest callback', async () => {
    const fetchSnapshot = jest.fn(async () => makeSnapshot({ id: nativeId }));
    const fetchSnapshotPage = jest.fn(async () => page());
    const onError = jest.fn();
    const session = createCloudAgentSession({
      kiloSessionId: routeId,
      resolveSession: async () => ({
        type: 'cloud-agent',
        kiloSessionId: routeId,
        cloudAgentSessionId: workspaceId,
      }),
      websocketBaseUrl: 'ws://localhost:9999',
      onError,
      transport: {
        api: createMockApi(),
        getTicket: async () => 'ticket',
        fetchSnapshot,
        fetchSnapshotPage,
      },
    });
    try {
      session.connect();
      await jest.advanceTimersByTimeAsync(0);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('fetchCloudSnapshotPage'));
      expect(fetchSnapshot).not.toHaveBeenCalled();
      expect(fetchSnapshotPage).not.toHaveBeenCalled();
    } finally {
      session.destroy();
    }
  });

  it.each(['remote', 'read-only'] as const)(
    'keeps %s sessions on their existing snapshot fetch path',
    async type => {
      const fetchSnapshotPage = jest.fn(async () => page({ info: { id: routeId }, messages: [] }));
      const fetchCloudSnapshotPage = jest.fn(async () => page());
      const session = createCloudAgentSession({
        kiloSessionId: routeId,
        resolveSession: async () => ({ type, kiloSessionId: routeId }),
        transport: {
          fetchSnapshot: async () => makeSnapshot({ id: routeId }),
          fetchSnapshotPage,
          fetchCloudSnapshotPage,
          userWebConnection: createUserWebConnection(),
        },
      });
      try {
        session.connect();
        await jest.advanceTimersByTimeAsync(0);
        // The live transport passes its abort signal; the historical transport
        // keeps its own bounded read and passes no options.
        expect(fetchSnapshotPage).toHaveBeenCalledWith(
          routeId,
          type === 'remote' ? { signal: expect.any(AbortSignal) } : {}
        );
        expect(fetchCloudSnapshotPage).not.toHaveBeenCalled();
      } finally {
        session.destroy();
      }
    }
  );
});
