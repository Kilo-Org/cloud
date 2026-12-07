/**
 * Tests for CloudAgentTransport — verifies event normalization, routing to
 * chat/service sinks, and lifecycle generation tracking.
 */
import type { CloudAgentEvent } from './schemas';
import { createEventHelpers } from './__fixtures__/helpers';
import type { ChatEvent, ChatEventVersion, ServiceEvent } from './normalizer';
import type { SessionStatus } from './schemas';
import { createCloudAgentTransport } from './cloud-agent-transport';
import type { SessionSnapshotFailure } from './snapshot-page';
import { createServiceState } from './service-state';
import { createMemoryStorage } from './storage/memory';
import { createChatProcessor } from './chat-processor';
import type { SessionSnapshot, SessionSnapshotPage, SessionSnapshotPageOutcome } from './types';
import { kiloId, cloudAgentId, makeSnapshot, stubUserMessage, deferred } from './test-helpers';

type MockWebSocket = {
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  close: jest.Mock;
  readyState: number;
};

let mockWs: MockWebSocket;
let webSocketConstructor: jest.Mock;

beforeEach(() => {
  mockWs = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    close: jest.fn(),
    readyState: 1,
  };

  webSocketConstructor = jest.fn(() => mockWs);

  // @ts-expect-error -- minimal WebSocket mock for testing
  global.WebSocket = webSocketConstructor;
});

afterEach(() => {
  // @ts-expect-error -- cleanup global mock
  delete global.WebSocket;
});

/** Flush microtask queue so Promise.all + .then in connect() settles. */
async function flushPromises(): Promise<void> {
  await new Promise(r => setTimeout(r, 0));
}

const emptySnapshot = makeSnapshot({ id: 'ses-1' });

it('renders native v2 parts through the workspace transport without v1 identifier rules', async () => {
  const sessionId = 'workspace_native';
  const nativeId = `ses_${'a'.repeat(26)}`;
  const source = {
    version: 'v2' as const,
    session: {
      id: nativeId,
      location: { directory: '/workspace/app' },
      time: { created: 1, updated: 2 },
    },
  };
  const storage = createMemoryStorage();
  const processor = createChatProcessor(storage);
  const factory = createCloudAgentTransport({
    sessionId: cloudAgentId(sessionId),
    kiloSessionId: kiloId(nativeId),
    api: createMockApi(),
    getTicket: () => 'local-ticket',
    websocketBaseUrl: 'ws://localhost:9999',
    fetchCloudSnapshotPage: async () => ({
      kind: 'success',
      source,
      info: { id: nativeId },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
      updateCursor: 0,
      totalCostMicrodollars: 0,
    }),
  });
  const transport = factory({
    onChatEvent: event => {
      processor.process(event);
    },
    onServiceEvent() {},
  });
  try {
    transport.connect();
    await flushPromises();
    const user = {
      id: 'msg_native_user',
      type: 'user',
      time: { created: 1 },
      text: 'native prompt',
    };
    const assistant = {
      id: 'msg_native_reply',
      type: 'assistant',
      time: { created: 2, completed: 3 },
      content: [{ type: 'text', text: 'visible native reply' }],
    };
    for (const [index, message] of [user, assistant].entries())
      sendRaw({
        eventId: index + 1,
        cursor: index + 1,
        sessionId,
        streamEventType: 'kilocode',
        timestamp: '2026-10-23T09:00:00Z',
        data: {
          type: 'conversation.message.updated',
          properties: { sessionID: nativeId, source, message, parentID: user.id },
        },
      });
    expect(storage.getParts(assistant.id)).toEqual([
      expect.objectContaining({ type: 'text', text: 'visible native reply' }),
    ]);
    expect(storage.getMessageInfo(assistant.id)).toMatchObject({
      role: 'assistant',
      parentID: user.id,
    });
  } finally {
    transport.destroy();
  }
});

it('continues a streaming child message after the parts of a page read outside the transport', async () => {
  const sessionId = 'workspace_child_positions';
  const childId = `ses_${'c'.repeat(26)}`;
  const chatEvents: ChatEvent[] = [];
  const factory = createCloudAgentTransport({
    sessionId: cloudAgentId(sessionId),
    kiloSessionId: kiloId(`ses_${'r'.repeat(26)}`),
    api: createMockApi(),
    getTicket: () => 'local-ticket',
    websocketBaseUrl: 'ws://localhost:9999',
    fetchCloudSnapshotPage: async () => ({
      kind: 'success',
      info: { id: `ses_${'r'.repeat(26)}` },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
      updateCursor: 0,
      totalCostMicrodollars: 0,
    }),
  });
  const transport = factory({ onChatEvent: event => chatEvents.push(event), onServiceEvent() {} });
  try {
    transport.connect();
    await flushPromises();
    transport.observeProjected?.([
      {
        info: {
          id: 'msg_child',
          sessionID: childId,
          role: 'assistant',
          time: { created: 2 },
        } as SessionSnapshot['messages'][number]['info'],
        parts: [
          {
            id: 'msg_child_000000',
            sessionID: childId,
            messageID: 'msg_child',
            type: 'text',
            text: 'a',
          },
          {
            id: 'msg_child_000001',
            sessionID: childId,
            messageID: 'msg_child',
            type: 'tool',
            callID: 'call_shell',
            tool: 'bash',
            state: { status: 'running', input: { command: 'pwd' }, time: { start: 2 } },
          },
        ],
      },
    ]);
    sendRaw({
      eventId: 1,
      cursor: 1,
      sessionId,
      streamEventType: 'kilocode',
      timestamp: '2026-11-04T09:00:00Z',
      data: {
        type: 'conversation.event',
        properties: {
          sessionID: childId,
          source: { version: 'v2' },
          event: {
            id: 'evt_child_text_1',
            type: 'session.text.delta',
            data: { sessionID: childId, assistantMessageID: 'msg_child', ordinal: 1, delta: 'b' },
          },
        },
      },
    });
    expect(chatEvents).toEqual([
      expect.objectContaining({ type: 'message.part.delta', partId: 'msg_child_000002' }),
    ]);
  } finally {
    transport.destroy();
  }
});

it('bounds session info versions and keeps the stale guard for recently updated sessions', async () => {
  const sessionId = 'workspace_children';
  const serviceEvents: ServiceEvent[] = [];
  const factory = createCloudAgentTransport({
    sessionId: cloudAgentId(sessionId),
    kiloSessionId: kiloId('ses-root'),
    api: createMockApi(),
    getTicket: () => 'local-ticket',
    websocketBaseUrl: 'ws://localhost:9999',
    fetchCloudSnapshotPage: async () => ({
      kind: 'success',
      info: { id: 'ses-root' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
      updateCursor: 0,
      totalCostMicrodollars: 0,
    }),
  });
  const transport = factory({
    onChatEvent() {},
    onServiceEvent: event => serviceEvents.push(event),
  });
  let cursor = 0;
  const updated = (id: string, at = ++cursor) =>
    sendRaw({
      eventId: 0,
      cursor: at,
      sessionId,
      streamEventType: 'kilocode',
      timestamp: '2026-10-23T09:00:00Z',
      data: { type: 'session.updated', properties: { info: { id } } },
    });
  const delivered = (id: string) =>
    serviceEvents.filter(event => event.type === 'session.updated' && event.info.id === id).length;
  try {
    transport.connect();
    await flushPromises();
    updated('ses-first');
    let rootCursor = 0;
    for (let index = 0; index < 3000; index += 1) {
      updated(`ses-child-${index}`);
      if (index % 100 === 0) {
        updated('ses-root');
        rootCursor = cursor;
      }
    }
    updated('ses-root', rootCursor - 1);
    updated('ses-first', 0);
    // The root stays recent, so its stale update is dropped; the first child
    // was evicted long ago and is no longer tracked.
    expect(delivered('ses-root')).toBe(30);
    expect(delivered('ses-first')).toBe(2);
  } finally {
    transport.destroy();
  }
});

function sendRaw(event: CloudAgentEvent): void {
  mockWs.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
}

function createMockApi() {
  return {
    send: jest.fn(() => Promise.resolve('sent')),
    interrupt: jest.fn(() => Promise.resolve('interrupted')),
    cancelQueuedMessage: jest.fn(() => Promise.resolve({ dropped: true })),
    answer: jest.fn(() => Promise.resolve('answered')),
    reject: jest.fn(() => Promise.resolve('rejected')),
    respondToPermission: jest.fn(() => Promise.resolve('responded')),
  };
}

function createTransportWithSinks(
  getTicket: (sessionId: string) => string | Promise<string> = () => 'test-ticket',
  onError?: (message: string, failure?: SessionSnapshotFailure) => void,
  api = createMockApi()
) {
  const chatEvents: ChatEvent[] = [];
  const serviceEvents: ServiceEvent[] = [];
  const stateErrors = jest.fn();
  const questionAsked = jest.fn();
  const state = createServiceState({
    rootSessionId: 'ses-1',
    onError: stateErrors,
    onQuestionAsked: questionAsked,
  });
  const stateNotifications = jest.fn();
  state.subscribe(stateNotifications);
  const replayComplete = jest.fn();

  const factory = createCloudAgentTransport({
    sessionId: cloudAgentId('ses-1'),
    kiloSessionId: kiloId('ses-1'),
    api,
    getTicket,
    fetchSnapshot: () => Promise.resolve(emptySnapshot),
    websocketBaseUrl: 'ws://localhost:9999',
    onError,
  });

  const transport = factory({
    onChatEvent: event => chatEvents.push(event),
    onServiceEvent: event => {
      serviceEvents.push(event);
      state.process(event);
    },
    onReplayStarted: () => state.beginReplay(),
    onReplayCanceled: () => state.cancelReplay(),
    onReplayComplete: () => {
      state.endReplay();
      replayComplete();
    },
  });

  return {
    transport,
    chatEvents,
    serviceEvents,
    api,
    state,
    stateNotifications,
    stateErrors,
    replayComplete,
    questionAsked,
  };
}

const { createEvent, kilocode, resetCounter } = createEventHelpers();

beforeEach(() => {
  resetCounter();
});

describe('CloudAgentTransport event routing', () => {
  it('completes bootstrap after a failed first socket and keeps live interactions and disconnects working', async () => {
    jest.useFakeTimers();
    const { transport, state, serviceEvents, stateNotifications, questionAsked, replayComplete } =
      createTransportWithSinks();
    const flushMicrotasks = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    try {
      transport.connect();
      await flushMicrotasks();
      mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();
      mockWs.onopen?.(new Event('open'));
      stateNotifications.mockClear();
      sendRaw(createEvent('connected', { bootstrapPending: true, cloudStatus: { type: 'ready' } }));
      sendRaw(
        kilocode('question.asked', {
          id: 'restored-question',
          sessionID: 'ses-1',
          questions: [{ question: 'Continue?', header: 'Approval', options: [] }],
        })
      );
      expect(stateNotifications).not.toHaveBeenCalled();
      expect(questionAsked).not.toHaveBeenCalled();
      sendRaw(createEvent('bootstrap.complete', {}));
      expect(replayComplete).toHaveBeenCalledTimes(1);
      expect(stateNotifications).toHaveBeenCalledTimes(1);
      expect(state.getStatus()).toEqual({ type: 'idle' });
      expect(questionAsked).toHaveBeenCalledWith('restored-question', [
        { question: 'Continue?', header: 'Approval', options: [] },
      ]);
      sendRaw(
        kilocode('question.asked', { id: 'live-question', sessionID: 'ses-1', questions: [] })
      );
      expect(serviceEvents).toContainEqual({
        type: 'question.unreadable',
        requestId: 'live-question',
      });
      expect(questionAsked).toHaveBeenCalledTimes(1);
      expect(state.getUnreadableQuestions()).toEqual([{ requestId: 'live-question' }]);
      mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      // A drop the transport retries reads as reconnecting, not as a loss.
      expect(state.getStatus()).toEqual({ type: 'disconnected', reconnecting: true });
    } finally {
      transport.destroy();
      jest.useRealTimers();
    }
  });

  it('does not mute state before the first stream message even if authentication is exhausted', async () => {
    const { transport, state, stateNotifications } = createTransportWithSinks();
    transport.connect();
    await flushPromises();
    mockWs.onclose?.({ code: 1008, reason: 'Unauthorized', wasClean: false } as CloseEvent);
    await flushPromises();
    mockWs.onclose?.({ code: 1008, reason: 'Unauthorized', wasClean: false } as CloseEvent);
    stateNotifications.mockClear();
    state.setStatus({ type: 'error', message: 'Authentication failed' });
    expect(stateNotifications).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it('publishes connection loss when authentication fails after a partial replay', async () => {
    const { transport, state, stateNotifications, stateErrors, serviceEvents } =
      createTransportWithSinks();
    transport.connect();
    await flushPromises();
    stateNotifications.mockClear();
    sendRaw(kilocode('session.error', { sessionID: 'ses-1', error: 'Historical overload' }));
    expect(stateNotifications).not.toHaveBeenCalled();
    mockWs.onclose?.({ code: 1008, reason: 'Unauthorized', wasClean: false } as CloseEvent);
    await flushPromises();
    mockWs.onclose?.({ code: 1008, reason: 'Unauthorized', wasClean: false } as CloseEvent);
    // The first close is a drop the transport retries, so it reads as
    // reconnecting. The second close spends the retry budget on an auth
    // failure, which escalates to one terminal loss.
    expect(state.getStatus()).toEqual({ type: 'disconnected', code: 'connection-lost' });
    expect(stateNotifications).toHaveBeenCalledTimes(2);
    expect(stateErrors).toHaveBeenCalledWith('Connection lost. Please retry in a moment.');
    expect(stateErrors).not.toHaveBeenCalledWith('Historical overload');
    expect(
      serviceEvents.filter(event => event.type === 'stopped' && event.exhausted === true)
    ).toHaveLength(1);
    transport.destroy();
  });

  it('keeps batching through a non-fatal stream error until bootstrap completion', async () => {
    const onError = jest.fn();
    const { transport, state, stateNotifications, stateErrors, replayComplete } =
      createTransportWithSinks(() => 'ticket', onError);
    transport.connect();
    await flushPromises();
    stateNotifications.mockClear();
    sendRaw(kilocode('session.error', { sessionID: 'ses-1', error: 'Old failure' }));
    mockWs.onmessage?.({
      data: JSON.stringify({
        type: 'error',
        code: 'WS_INTERNAL_ERROR',
        message: 'Replay read failed',
      }),
    } as MessageEvent);
    expect(onError).toHaveBeenCalledWith('Replay read failed');
    sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
    sendRaw(createEvent('connected', { bootstrapPending: true, sessionStatus: { type: 'idle' } }));
    expect(stateNotifications).not.toHaveBeenCalled();
    expect(stateErrors).not.toHaveBeenCalled();
    sendRaw(createEvent('bootstrap.complete', {}));
    expect(state.getStatus()).toEqual({ type: 'idle' });
    expect(stateNotifications).toHaveBeenCalledTimes(1);
    expect(replayComplete).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it('does not publish a historical overload after a later successful turn', async () => {
    const { transport, state, stateNotifications, stateErrors, replayComplete } =
      createTransportWithSinks();
    transport.connect();
    await flushPromises();
    expect(new URL(webSocketConstructor.mock.calls[0][0]).searchParams.get('bootstrap')).toBe(
      'true'
    );
    stateNotifications.mockClear();

    sendRaw(kilocode('session.error', { sessionID: 'ses-1', error: 'Old overload' }));
    sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
    sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'idle' } }));
    sendRaw(createEvent('complete', { currentBranch: 'feature' }));
    sendRaw(createEvent('connected', { bootstrapPending: true, cloudStatus: { type: 'ready' } }));
    sendRaw(
      createEvent('cloud.message.queued', {
        messageId: 'old-failure',
        content: 'Old prompt',
        delivery: 'queued',
      })
    );
    sendRaw(
      createEvent('cloud.message.failed', {
        messageId: 'old-failure',
        reason: 'exhausted',
        error: 'Old overload',
      })
    );
    expect(stateNotifications).not.toHaveBeenCalled();
    expect(stateErrors).not.toHaveBeenCalled();
    expect(replayComplete).not.toHaveBeenCalled();

    sendRaw(createEvent('bootstrap.complete', {}));
    expect(stateNotifications).toHaveBeenCalledTimes(1);
    expect(state.getStatus()).toEqual({ type: 'idle' });
    expect(state.getPendingMessages().get('old-failure')).toMatchObject({
      status: 'failed',
      error: 'Old overload',
    });
    expect(stateErrors).not.toHaveBeenCalled();
    expect(replayComplete).toHaveBeenCalledTimes(1);
    sendRaw(createEvent('bootstrap.complete', {}));
    expect(replayComplete).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it('publishes a genuinely failed latest turn even when its activity is idle', async () => {
    const { transport, state, stateNotifications, stateErrors } = createTransportWithSinks();
    transport.connect();
    await flushPromises();
    stateNotifications.mockClear();
    sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
    sendRaw(kilocode('session.error', { sessionID: 'ses-1', error: 'Current provider failure' }));
    sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'idle' } }));
    sendRaw(createEvent('connected', { bootstrapPending: true, cloudStatus: { type: 'ready' } }));
    expect(stateNotifications).not.toHaveBeenCalled();
    expect(stateErrors).not.toHaveBeenCalled();
    sendRaw(createEvent('bootstrap.complete', {}));
    expect(state.getActivity()).toEqual({ type: 'idle' });
    expect(state.getStatus()).toEqual({ type: 'error', message: 'Current provider failure' });
    expect(stateErrors).toHaveBeenCalledTimes(1);
    expect(stateErrors).toHaveBeenCalledWith('Current provider failure');
    expect(stateNotifications).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it('restores only current questions and permissions at bootstrap completion', async () => {
    const { transport, state, stateNotifications } = createTransportWithSinks();
    transport.connect();
    await flushPromises();
    stateNotifications.mockClear();
    const questions = [{ question: 'Continue?', header: 'Approval', options: [] }];
    sendRaw(kilocode('question.asked', { id: 'old-question', sessionID: 'ses-1', questions }));
    sendRaw(createEvent('connected', { bootstrapPending: true }));
    sendRaw(kilocode('question.asked', { id: 'current-question', sessionID: 'ses-1', questions }));
    sendRaw(
      kilocode('permission.asked', {
        id: 'current-permission',
        sessionID: 'ses-1',
        permission: 'bash',
        patterns: ['*'],
        metadata: {},
        always: [],
      })
    );
    expect(stateNotifications).not.toHaveBeenCalled();
    sendRaw(createEvent('bootstrap.complete', {}));
    expect(state.getQuestion()?.requestId).toBe('current-question');
    expect(state.getPermission()?.requestId).toBe('current-permission');
    expect(stateNotifications).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it('releases the restoration batch on disconnect before bootstrap completion', async () => {
    const { transport, state, stateNotifications, stateErrors } = createTransportWithSinks();
    transport.connect();
    await flushPromises();
    stateNotifications.mockClear();
    sendRaw(createEvent('complete', {}));
    sendRaw(kilocode('session.error', { sessionID: 'ses-1', error: 'Old failure' }));
    expect(stateNotifications).not.toHaveBeenCalled();
    mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
    expect(state.getStatus()).toEqual({ type: 'disconnected', reconnecting: true });
    expect(stateErrors).not.toHaveBeenCalledWith('Old failure');
    expect(stateNotifications).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it('suppresses activity replay again on reconnect without dropping missed chat events', async () => {
    jest.useFakeTimers();
    const { transport, serviceEvents, chatEvents, stateNotifications } = createTransportWithSinks();
    const flushMicrotasks = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    try {
      transport.connect();
      await flushMicrotasks();
      sendRaw(
        createEvent('connected', { bootstrapPending: true, sessionStatus: { type: 'busy' } })
      );
      sendRaw(createEvent('bootstrap.complete', {}));
      sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();
      mockWs.onopen?.(new Event('open'));
      const beforeReplay = stateNotifications.mock.calls.length;
      sendRaw(
        kilocode('session.status', {
          sessionID: 'ses-1',
          status: { type: 'retry', attempt: 1, message: 'Old overload', next: 5000 },
        })
      );
      sendRaw(
        kilocode('message.updated', {
          info: {
            id: 'missed-message',
            sessionID: 'ses-1',
            role: 'assistant',
            time: { created: 1 },
          },
        })
      );
      expect(stateNotifications).toHaveBeenCalledTimes(beforeReplay);
      expect(chatEvents.at(-1)).toEqual(expect.objectContaining({ type: 'message.updated' }));
      sendRaw(
        createEvent('connected', { bootstrapPending: true, sessionStatus: { type: 'idle' } })
      );
      expect(stateNotifications).toHaveBeenCalledTimes(beforeReplay);
      sendRaw(createEvent('bootstrap.complete', {}));
      expect(stateNotifications).toHaveBeenCalledTimes(beforeReplay + 1);
      expect(serviceEvents.at(-1)).toEqual(
        expect.objectContaining({
          type: 'connected',
          sessionStatus: { type: 'idle' },
        })
      );
      sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      expect(serviceEvents.at(-1)).toEqual({
        type: 'session.status',
        sessionId: 'ses-1',
        status: { type: 'busy' },
      });
    } finally {
      transport.destroy();
      jest.useRealTimers();
    }
  });

  it('suppresses historical activity until the authoritative connected snapshot and keeps live updates', async () => {
    const { transport, serviceEvents, stateNotifications } = createTransportWithSinks();
    transport.connect();
    await flushPromises();
    const initialNotifications = stateNotifications.mock.calls.length;
    for (const status of [
      { type: 'busy' },
      { type: 'retry', attempt: 1, message: 'Overloaded', next: 5000 },
      { type: 'idle' },
    ]) {
      sendRaw(kilocode('session.status', { sessionID: 'ses-1', status }));
    }
    expect(stateNotifications).toHaveBeenCalledTimes(initialNotifications);
    sendRaw(
      createEvent('connected', {
        sessionStatus: { type: 'retry', attempt: 2, message: 'Current retry', next: 5000 },
      })
    );
    expect(serviceEvents.at(-1)).toEqual(
      expect.objectContaining({
        type: 'connected',
        sessionStatus: { type: 'retry', attempt: 2, message: 'Current retry', next: 5000 },
      })
    );
    sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'idle' } }));
    expect(serviceEvents.at(-1)).toEqual({
      type: 'session.status',
      sessionId: 'ses-1',
      status: { type: 'idle' },
    });
    transport.destroy();
  });

  it('folds all replayed statuses before publishing the final state when connected omits sessionStatus', async () => {
    const { transport, serviceEvents, state, stateNotifications } = createTransportWithSinks();
    transport.connect();
    await flushPromises();
    const initialEvents = [...serviceEvents];
    const initialNotifications = stateNotifications.mock.calls.length;
    sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
    sendRaw(kilocode('session.status', { sessionID: 'child-1', status: { type: 'busy' } }));
    sendRaw(
      kilocode('session.status', {
        sessionID: 'ses-1',
        status: { type: 'retry', attempt: 1, message: 'Overloaded', next: 5000 },
      })
    );
    expect(stateNotifications).toHaveBeenCalledTimes(initialNotifications);

    sendRaw(createEvent('connected', {}));
    expect(serviceEvents.slice(initialEvents.length)).toEqual([
      { type: 'session.status', sessionId: 'ses-1', status: { type: 'busy' } },
      { type: 'session.status', sessionId: 'child-1', status: { type: 'busy' } },
      {
        type: 'session.status',
        sessionId: 'ses-1',
        status: { type: 'retry', attempt: 1, message: 'Overloaded', next: 5000 },
      },
      expect.objectContaining({ type: 'connected' }),
    ]);
    expect(state.getActivity()).toEqual({ type: 'retrying', attempt: 1, message: 'Overloaded' });
    expect(stateNotifications).toHaveBeenCalledTimes(initialNotifications + 1);
    transport.destroy();
  });

  it('prefers the connected root status over replayed root status but keeps child status', async () => {
    const { transport, serviceEvents } = createTransportWithSinks();
    transport.connect();
    await flushPromises();
    const initialEvents = [...serviceEvents];
    sendRaw(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
    sendRaw(kilocode('session.status', { sessionID: 'child-1', status: { type: 'idle' } }));

    sendRaw(createEvent('connected', { sessionStatus: { type: 'idle' } }));
    expect(serviceEvents.slice(initialEvents.length)).toEqual([
      { type: 'session.status', sessionId: 'ses-1', status: { type: 'busy' } },
      { type: 'session.status', sessionId: 'child-1', status: { type: 'idle' } },
      expect.objectContaining({ type: 'connected', sessionStatus: { type: 'idle' } }),
    ]);
    transport.destroy();
  });

  it.each([
    ['question.asked', { id: 'request-1' }, 'question.unreadable'],
    [
      'question.asked',
      {
        id: 'request-1',
        questions: [{ question: 'Continue?', header: 'Approval', options: [] }],
      },
      'question.asked',
    ],
    ['question.replied', { requestID: 'request-1' }, 'question.replied'],
    ['question.rejected', { requestID: 'request-1' }, 'question.rejected'],
    [
      'permission.asked',
      { id: 'request-1', permission: 'bash', patterns: [], metadata: {}, always: [] },
      'permission.asked',
    ],
    ['permission.replied', { requestID: 'request-1' }, 'permission.replied'],
  ])(
    'suppresses historical %s until connected, then delivers current interactions',
    async (type, properties, emittedType) => {
      const { transport, serviceEvents } = createTransportWithSinks();
      transport.connect();
      await flushPromises();
      const previousEvents = [...serviceEvents];

      sendRaw(kilocode(type, properties));
      expect(serviceEvents).toEqual(previousEvents);

      sendRaw(createEvent('connected', {}));
      sendRaw(kilocode(type, properties));
      expect(serviceEvents.at(-1)).toEqual(
        expect.objectContaining({ type: emittedType, requestId: 'request-1' })
      );
      transport.destroy();
    }
  );

  it('routes chat events to onChatEvent', async () => {
    const { transport, chatEvents, serviceEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();
    sendRaw(
      kilocode('message.updated', {
        info: {
          id: 'msg-1',
          sessionID: 'ses-1',
          role: 'assistant',
          time: { created: 1 },
        },
      })
    );

    expect(chatEvents).toHaveLength(1);
    expect(chatEvents[0]).toEqual(expect.objectContaining({ type: 'message.updated' }));
    expect(serviceEvents).toHaveLength(1);
    expect(serviceEvents[0]).toEqual(expect.objectContaining({ type: 'session.created' }));

    transport.destroy();
  });

  it('routes service events to onServiceEvent', async () => {
    const { transport, chatEvents, serviceEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();
    sendRaw(createEvent('connected', {}));
    sendRaw(
      kilocode('session.status', {
        sessionID: 'ses-1',
        status: { type: 'busy' },
      })
    );

    expect(serviceEvents).toHaveLength(3);
    expect(serviceEvents[0]).toEqual(expect.objectContaining({ type: 'session.created' }));
    expect(serviceEvents[2]).toEqual(expect.objectContaining({ type: 'session.status' }));
    expect(chatEvents).toHaveLength(0);

    transport.destroy();
  });

  it('routes cached command catalogs emitted without an execution ID', async () => {
    const { transport, serviceEvents } = createTransportWithSinks();
    const commands = [
      {
        name: 'deploy-prod',
        description: 'Deploy production',
        hints: ['$ARGUMENTS'],
        source: 'command',
      },
    ];

    transport.connect();
    await flushPromises();
    sendRaw({
      eventId: 0,
      executionId: null,
      sessionId: 'ses-1',
      streamEventType: 'commands.available',
      timestamp: new Date().toISOString(),
      data: { commands },
    });

    expect(serviceEvents).toContainEqual({
      type: 'commands.available',
      commands,
    });

    transport.destroy();
  });

  it('routes snapshot-ready events without executionId only to the service sink', async () => {
    const { transport, chatEvents, serviceEvents } = createTransportWithSinks();
    transport.connect();
    await flushPromises();
    sendRaw({
      eventId: 5,
      sessionId: 'ses-1',
      streamEventType: 'cloud.worktree.changes.ready',
      timestamp: '2026-09-02T00:00:00.000Z',
      data: { revision: 3 },
    });
    expect(serviceEvents.at(-1)).toEqual({
      type: 'worktree.changes.ready',
      cloudSessionId: 'ses-1',
      revision: 3,
    });
    expect(chatEvents).toEqual([]);
    transport.destroy();
  });

  it.each(['cloud.worktree.changes.ready', 'connected'])(
    'drops %s envelopes for another Cloud session',
    async streamEventType => {
      const { transport, chatEvents, serviceEvents } = createTransportWithSinks();
      transport.connect();
      await flushPromises();
      const previousEvents = [...serviceEvents];
      sendRaw(createEvent(streamEventType, { revision: 3 }, 'other-session'));
      expect(serviceEvents).toEqual(previousEvents);
      expect(chatEvents).toEqual([]);
      transport.destroy();
    }
  );

  it('routes mixed events to correct sinks', async () => {
    const { transport, chatEvents, serviceEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();
    sendRaw(createEvent('connected', {}));

    sendRaw(
      kilocode('message.updated', {
        info: {
          id: 'msg-1',
          sessionID: 'ses-1',
          role: 'assistant',
          time: { created: 1 },
        },
      })
    );

    sendRaw(
      kilocode('session.status', {
        sessionID: 'ses-1',
        status: { type: 'busy' },
      })
    );

    sendRaw(
      kilocode('message.part.delta', {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 'part-1',
        field: 'text',
        delta: 'hello',
      })
    );

    expect(chatEvents).toHaveLength(2);
    expect(chatEvents[0]).toEqual(expect.objectContaining({ type: 'message.updated' }));
    expect(chatEvents[1]).toEqual(expect.objectContaining({ type: 'message.part.delta' }));

    expect(serviceEvents).toHaveLength(3);
    expect(serviceEvents[0]).toEqual(expect.objectContaining({ type: 'session.created' }));
    expect(serviceEvents[2]).toEqual(expect.objectContaining({ type: 'session.status' }));

    transport.destroy();
  });

  it('ignores invalid events', () => {
    const { transport, chatEvents, serviceEvents } = createTransportWithSinks();

    transport.connect();
    mockWs.onmessage?.({ data: 'not json at all' } as MessageEvent);

    expect(chatEvents).toHaveLength(0);
    expect(serviceEvents).toHaveLength(0);

    transport.destroy();
  });

  it('drops suggestion events since cloud-agent has no accept/dismiss command path', async () => {
    const { transport, chatEvents, serviceEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();

    const serviceCountBefore = serviceEvents.length;

    sendRaw(
      kilocode('suggestion.shown', {
        id: 'sug-1',
        text: 'review your changes',
        actions: [{ label: 'review', prompt: '/review' }],
      })
    );
    sendRaw(kilocode('suggestion.accepted', { requestID: 'sug-1', index: 0 }));
    sendRaw(kilocode('suggestion.dismissed', { requestID: 'sug-1' }));

    expect(serviceEvents).toHaveLength(serviceCountBefore);
    expect(chatEvents).toHaveLength(0);

    transport.destroy();
  });
});

describe('CloudAgentTransport unexpected disconnect', () => {
  it('synthesizes stopped event on unexpected disconnect', async () => {
    const { transport, serviceEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();
    sendRaw(
      kilocode('session.status', {
        sessionID: 'ses-1',
        status: { type: 'busy' },
      })
    );

    // Non-auth close triggers onUnexpectedDisconnect in connection.ts
    mockWs.onclose?.({
      code: 1011,
      reason: 'network dropped',
      wasClean: false,
    } as CloseEvent);

    const stoppedEvents = serviceEvents.filter(e => e.type === 'stopped');
    expect(stoppedEvents).toHaveLength(1);
    expect(stoppedEvents[0]).toEqual({
      type: 'stopped',
      reason: 'transport-disconnected',
    });

    transport.destroy();
  });

  it('suppresses synthetic stopped if already received via event pipeline', () => {
    const { transport, serviceEvents } = createTransportWithSinks();

    transport.connect();
    sendRaw(
      kilocode('session.status', {
        sessionID: 'ses-1',
        status: { type: 'busy' },
      })
    );

    sendRaw(createEvent('complete', { currentBranch: 'main' }));

    const stoppedBefore = serviceEvents.filter(e => e.type === 'stopped').length;

    mockWs.onclose?.({
      code: 1011,
      reason: 'network dropped',
      wasClean: false,
    } as CloseEvent);

    const stoppedAfter = serviceEvents.filter(e => e.type === 'stopped').length;
    expect(stoppedAfter).toBe(stoppedBefore);

    transport.destroy();
  });
});

describe('CloudAgentTransport ticket handling', () => {
  it('paints an authorized history page while the stream ticket is still pending', async () => {
    let resolveTicket: ((ticket: string) => void) | undefined;
    const ticket = new Promise<string>(resolve => {
      resolveTicket = resolve;
    });
    const onInitialPageLoaded = jest.fn();
    const page = {
      kind: 'success' as const,
      info: { id: 'ses-1' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    };
    const transport = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => ticket,
      fetchSnapshotPage: async () => page,
      onInitialPageLoaded,
      websocketBaseUrl: 'ws://localhost:9999',
    })({ onChatEvent: () => undefined, onServiceEvent: () => undefined });

    transport.connect();
    await flushPromises();
    expect(onInitialPageLoaded).toHaveBeenCalledWith(page);
    expect(webSocketConstructor).not.toHaveBeenCalled();

    resolveTicket?.('ticket');
    await flushPromises();
    expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    transport.destroy();
  });

  it.each([
    [undefined, null],
    ['full', null],
    ['preview', 'preview'],
  ] as const)('requests replay tool display %s as %s', async (toolDisplay, expected) => {
    const transport = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'ticket',
      fetchSnapshot: () => Promise.resolve(emptySnapshot),
      websocketBaseUrl: 'ws://localhost:9999',
      ...(toolDisplay === undefined ? {} : { toolDisplay }),
    })({ onChatEvent: () => undefined, onServiceEvent: () => undefined });
    transport.connect();
    await flushPromises();
    expect(new URL(webSocketConstructor.mock.calls[0][0]).searchParams.get('toolDisplay')).toBe(
      expected
    );
    transport.destroy();
  });

  it('calls getTicket with sessionId', () => {
    const getTicket = jest.fn((_sessionId: string) => 'ticket-abc');
    const { transport } = createTransportWithSinks(getTicket);

    transport.connect();

    expect(getTicket).toHaveBeenCalledWith('ses-1');

    transport.destroy();
  });

  it.each(['disconnect', 'destroy', 'ticket-error'] as const)(
    'does not paint a late history page after %s',
    async outcome => {
      let resolvePage: ((page: SessionSnapshotPageOutcome) => void) | undefined;
      const pendingPage = new Promise<SessionSnapshotPageOutcome>(resolve => {
        resolvePage = resolve;
      });
      const onInitialPageLoaded = jest.fn();
      const transport = createCloudAgentTransport({
        sessionId: cloudAgentId('ses-1'),
        kiloSessionId: kiloId('ses-1'),
        api: createMockApi(),
        getTicket: () =>
          outcome === 'ticket-error' ? Promise.reject(new Error('Ticket denied')) : 'ticket',
        fetchSnapshotPage: () => pendingPage,
        onInitialPageLoaded,
        websocketBaseUrl: 'ws://localhost:9999',
        onError: jest.fn(),
      })({ onChatEvent: () => undefined, onServiceEvent: () => undefined });
      transport.connect();
      await flushPromises();
      if (outcome !== 'ticket-error') transport[outcome]();
      resolvePage?.({
        kind: 'success',
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      });
      await flushPromises();
      expect(onInitialPageLoaded).not.toHaveBeenCalled();
      expect(webSocketConstructor).not.toHaveBeenCalled();
      transport.destroy();
    }
  );

  it('handles async getTicket', async () => {
    const getTicket = jest.fn((_sessionId: string) => Promise.resolve('async-ticket'));
    const { transport, serviceEvents } = createTransportWithSinks(getTicket);

    transport.connect();
    await flushPromises();

    expect(webSocketConstructor).toHaveBeenCalled();

    sendRaw(createEvent('connected', {}));
    sendRaw(
      kilocode('session.status', {
        sessionID: 'ses-1',
        status: { type: 'busy' },
      })
    );
    expect(serviceEvents).toHaveLength(3);

    transport.destroy();
  });

  it('refreshes an expiring ticket before opening the websocket', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const getTicket = jest
      .fn()
      .mockResolvedValueOnce({
        ticket: 'expiring-ticket',
        expiresAt: nowSeconds + 5,
      })
      .mockResolvedValueOnce({
        ticket: 'fresh-ticket',
        expiresAt: nowSeconds + 60,
      });
    const { transport } = createTransportWithSinks(getTicket);

    transport.connect();
    await flushPromises();
    await Promise.resolve();
    await Promise.resolve();

    expect(getTicket).toHaveBeenCalledTimes(2);
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    expect(webSocketConstructor.mock.calls[0]?.[0]).toContain('ticket=fresh-ticket');

    transport.destroy();
  });
});

describe('CloudAgentTransport lifecycle', () => {
  it('disconnect() closes connection', async () => {
    const { transport } = createTransportWithSinks();

    transport.connect();
    await flushPromises();
    transport.disconnect();

    expect(mockWs.close).toHaveBeenCalled();
  });

  it('destroy() closes connection', async () => {
    const { transport } = createTransportWithSinks();

    transport.connect();
    await flushPromises();
    transport.destroy();

    expect(mockWs.close).toHaveBeenCalled();
  });

  it.each(['disconnect', 'destroy'] as const)(
    '%s rejects late ready and connected frames',
    async stop => {
      const { transport, chatEvents, serviceEvents } = createTransportWithSinks();
      transport.connect();
      await flushPromises();
      const oldOnMessage = mockWs.onmessage;
      const previousEvents = [...serviceEvents];
      transport[stop]();
      for (const streamEventType of ['cloud.worktree.changes.ready', 'connected']) {
        oldOnMessage?.({
          data: JSON.stringify(createEvent(streamEventType, { revision: 3 })),
        } as MessageEvent);
      }
      expect(serviceEvents).toEqual(previousEvents);
      expect(chatEvents).toEqual([]);
      transport.destroy();
    }
  );

  it('stale generation after disconnect prevents connection creation', async () => {
    const resolveTicket: { resolve?: (value: string) => void } = {};
    const getTicket = jest.fn(
      () =>
        new Promise<string>(resolve => {
          resolveTicket.resolve = resolve;
        })
    );
    const { transport } = createTransportWithSinks(getTicket);

    transport.connect();

    // disconnect before ticket resolves — bumps generation
    transport.disconnect();

    resolveTicket.resolve?.('late-ticket');
    await flushPromises();

    // Only the first WebSocket (from disconnect closing) should exist;
    // no new WebSocket created from the stale ticket resolution
    const constructorCallsAfterDisconnect = webSocketConstructor.mock.calls.length;

    // The initial connect() didn't create a WS (ticket was async and unresolved),
    // so no WS should have been constructed at all.
    expect(constructorCallsAfterDisconnect).toBe(0);
  });
});

describe('CloudAgentTransport command delegation', () => {
  it('converts a Kilo model ref before delegating to api.send', async () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    await transport.send!({
      messageId: 'msg_123456789abc123456789AB005',
      payload: {
        type: 'prompt',
        prompt: 'hello',
        mode: 'code',
        model: { providerID: 'kilo', modelID: 'gpt-4' },
      },
    });

    expect(api.send).toHaveBeenCalledWith({
      sessionId: 'ses-1',
      messageId: 'msg_123456789abc123456789AB005',
      payload: {
        type: 'prompt',
        prompt: 'hello',
        mode: 'code',
        model: 'gpt-4',
      },
    });

    transport.destroy();
  });

  it('converts a Kilo model ref and forwards mode and variant for a command', async () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    await transport.send!({
      messageId: 'msg_123456789abc123456789AB008',
      payload: {
        type: 'command',
        command: 'compact',
        arguments: '--aggressive',
        mode: 'code',
        model: { providerID: 'kilo', modelID: 'gpt-4' },
        variant: 'high',
      },
    });

    expect(api.send).toHaveBeenCalledWith({
      sessionId: 'ses-1',
      messageId: 'msg_123456789abc123456789AB008',
      payload: {
        type: 'command',
        command: 'compact',
        arguments: '--aggressive',
        mode: 'code',
        model: 'gpt-4',
        variant: 'high',
      },
    });

    transport.destroy();
  });

  it('rejects a non-Kilo model ref on a command before calling the Cloud Agent API', async () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    await expect(
      transport.send!({
        messageId: 'msg_123456789abc123456789AB009',
        payload: {
          type: 'command',
          command: 'compact',
          arguments: '',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
        },
      })
    ).rejects.toThrow('Cloud Agent only supports Kilo models');
    expect(api.send).not.toHaveBeenCalled();

    transport.destroy();
  });

  it('keeps a command without overrides backward compatible on the wire', async () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    await transport.send!({
      messageId: 'msg_123456789abc123456789AB00A',
      payload: { type: 'command', command: 'help', arguments: '' },
    });

    expect(api.send).toHaveBeenCalledWith({
      sessionId: 'ses-1',
      messageId: 'msg_123456789abc123456789AB00A',
      payload: { type: 'command', command: 'help', arguments: '' },
    });

    transport.destroy();
  });

  it('rejects a non-Kilo model ref before calling the Cloud Agent API', async () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    await expect(
      transport.send!({
        messageId: 'msg_123456789abc123456789AB006',
        payload: {
          type: 'prompt',
          prompt: 'hello',
          mode: 'code',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
        },
      })
    ).rejects.toThrow('Cloud Agent only supports Kilo models');
    expect(api.send).not.toHaveBeenCalled();

    transport.destroy();
  });

  it('converts Kilo model refs while preserving canonical document attachments', async () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.pdf'],
    };

    await transport.send!({
      messageId: 'msg_123456789abc123456789AB007',
      payload: {
        type: 'prompt',
        prompt: 'read it',
        mode: 'code',
        model: { providerID: 'kilo', modelID: 'gpt-4' },
      },
      attachments,
    });

    expect(api.send).toHaveBeenCalledWith({
      sessionId: 'ses-1',
      messageId: 'msg_123456789abc123456789AB007',
      payload: {
        type: 'prompt',
        prompt: 'read it',
        mode: 'code',
        model: 'gpt-4',
      },
      attachments,
    });

    transport.destroy();
  });

  it('interrupt() delegates to api.interrupt with bound sessionId', () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    void transport.interrupt!();

    expect(api.interrupt).toHaveBeenCalledWith({ sessionId: 'ses-1' });

    transport.destroy();
  });

  it('dropQueuedMessage() delegates to api.cancelQueuedMessage with bound sessionId', async () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    await expect(transport.dropQueuedMessage!('msg-queued-1')).resolves.toEqual({
      dropped: true,
    });

    expect(api.cancelQueuedMessage).toHaveBeenCalledWith({
      sessionId: 'ses-1',
      messageId: 'msg-queued-1',
    });

    transport.destroy();
  });

  it('answer() delegates to api.answer with bound sessionId', () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    void transport.answer!({ requestId: 'req-1', answers: [['yes']] });

    expect(api.answer).toHaveBeenCalledWith({
      sessionId: 'ses-1',
      requestId: 'req-1',
      answers: [['yes']],
    });

    transport.destroy();
  });

  it('reject() delegates to api.reject with bound sessionId', () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    void transport.reject!({ requestId: 'req-2' });

    expect(api.reject).toHaveBeenCalledWith({
      sessionId: 'ses-1',
      requestId: 'req-2',
    });

    transport.destroy();
  });

  it('respondToPermission() delegates to api.respondToPermission with bound sessionId', () => {
    const api = createMockApi();
    const { transport } = createTransportWithSinks(undefined, undefined, api);

    void transport.respondToPermission!({
      requestId: 'req-3',
      response: 'once',
    });

    expect(api.respondToPermission).toHaveBeenCalledWith({
      sessionId: 'ses-1',
      requestId: 'req-3',
      response: 'once',
    });

    transport.destroy();
  });
});

describe('CloudAgentTransport snapshot refetch on reconnect', () => {
  it('does not resurrect answered questions during reconnect replay', async () => {
    jest.useFakeTimers();
    const { transport, serviceEvents } = createTransportWithSinks();
    const answeredQuestion = {
      id: 'answered-question',
      questions: [{ question: 'Continue?', header: 'Approval', options: [] }],
    };
    try {
      transport.connect();
      await flushMicrotasks();
      sendRaw(createEvent('connected', {}));
      sendRaw(kilocode('question.asked', answeredQuestion));
      sendRaw(kilocode('question.replied', { requestID: 'answered-question' }));

      const reconnectedWs = await simulateReconnect(kilocode('question.asked', answeredQuestion));
      expect(serviceEvents.filter(event => event.type === 'question.asked')).toHaveLength(1);
      sendRawOn(reconnectedWs, kilocode('question.replied', { requestID: 'answered-question' }));
      expect(serviceEvents.filter(event => event.type === 'question.replied')).toHaveLength(1);

      sendRawOn(reconnectedWs, createEvent('connected', {}));
      sendRawOn(reconnectedWs, kilocode('question.asked', { id: 'pending-question' }));
      expect(serviceEvents.at(-1)).toEqual({
        type: 'question.unreadable',
        requestId: 'pending-question',
      });
    } finally {
      transport.destroy();
      jest.useRealTimers();
    }
  });

  // Microtask-based flush that works under jest.useFakeTimers()
  // (unlike flushPromises which uses setTimeout and hangs with fake timers)
  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  }

  function createTransportWithControllableSnapshot(
    snapshotOverride?: ReturnType<typeof makeSnapshot>
  ) {
    const chatEvents: ChatEvent[] = [];
    const serviceEvents: ServiceEvent[] = [];
    const snapshot = snapshotOverride ?? emptySnapshot;
    const fetchSnapshot = jest.fn(() => Promise.resolve(snapshot));

    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'test-ticket',
      fetchSnapshot,
      websocketBaseUrl: 'ws://localhost:9999',
    });

    const transport = factory({
      onChatEvent: event => chatEvents.push(event),
      onServiceEvent: event => serviceEvents.push(event),
    });

    return { transport, chatEvents, serviceEvents, fetchSnapshot };
  }

  function sendRawOn(ws: MockWebSocket, event: CloudAgentEvent): void {
    ws.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
  }

  /** Kilocode event with the eventId: 0 sentinel — never advances the replay cursor. */
  function sentinelStatus(): CloudAgentEvent {
    return {
      eventId: 0,
      executionId: null,
      sessionId: 'ses-1',
      streamEventType: 'kilocode',
      timestamp: new Date().toISOString(),
      data: {
        type: 'session.status',
        properties: { sessionID: 'ses-1', status: { type: 'busy' } },
      },
    };
  }

  /** Establish connection, simulate close + reconnect, return the new WS mock. */
  async function simulateReconnect(establishEvent?: CloudAgentEvent): Promise<MockWebSocket> {
    mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);

    jest.advanceTimersByTime(2000);
    await flushMicrotasks();

    const newMockWs = webSocketConstructor.mock.results.at(-1)?.value as MockWebSocket;

    newMockWs.onopen?.(new Event('open'));
    sendRawOn(
      newMockWs,
      establishEvent ??
        kilocode('session.status', {
          sessionID: 'ses-1',
          status: { type: 'busy' },
        })
    );

    return newMockWs;
  }

  it('threads a settled tool part settle time through the snapshot replay', async () => {
    const taskPart = {
      id: 'part-task-1',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool' as const,
      callID: 'call-1',
      tool: 'task',
      state: {
        status: 'completed' as const,
        input: {},
        output: 'done',
        title: 'task',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const snapshot: SessionSnapshot = {
      info: { id: 'ses-1' },
      messages: [
        {
          info: stubUserMessage({ id: 'msg-1', sessionID: 'ses-1' }),
          parts: [taskPart],
        },
      ],
    };
    const { transport, chatEvents } = createTransportWithControllableSnapshot(snapshot);

    transport.connect();
    await flushMicrotasks();

    expect(chatEvents).toContainEqual({ type: 'message.part.updated', part: taskPart, time: 2 });

    transport.destroy();
  });

  it('resumes from the replay cursor on reconnect instead of refetching the snapshot', async () => {
    jest.useFakeTimers();
    try {
      const { transport, serviceEvents, fetchSnapshot } = createTransportWithControllableSnapshot();

      transport.connect();
      await flushMicrotasks();

      expect(fetchSnapshot).toHaveBeenCalledTimes(1);

      // Establish connection with a persisted event — its id becomes the cursor.
      const establish = kilocode('session.status', {
        sessionID: 'ses-1',
        status: { type: 'busy' },
      });
      sendRaw(establish);

      const serviceCountBefore = serviceEvents.length;

      const newMockWs = await simulateReconnect();
      await flushMicrotasks();

      // The socket replays missed events itself via fromId — no snapshot
      // refetch, and no snapshot-driven session.created.
      expect(fetchSnapshot).toHaveBeenCalledTimes(1);
      const reconnectUrl = String(webSocketConstructor.mock.calls.at(-1)?.[0]);
      expect(reconnectUrl).toContain(`fromId=${establish.eventId}`);
      expect(reconnectUrl).not.toContain('replay=false');

      const replayedCreated = serviceEvents
        .slice(serviceCountBefore)
        .filter(e => e.type === 'session.created');
      expect(replayedCreated).toHaveLength(0);

      transport.destroy();
      newMockWs.onclose?.({
        code: 1000,
        reason: '',
        wasClean: true,
      } as CloseEvent);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refetches the snapshot on reconnect when no replay cursor exists and upserts it', async () => {
    jest.useFakeTimers();
    try {
      const snapshotWithMessages = makeSnapshot({ id: 'ses-1' }, [
        {
          info: {
            id: 'msg-1',
            sessionID: 'ses-1',
            role: 'user',
            time: { created: 1 },
            agent: 'build',
            model: { providerID: 'a', modelID: 'b' },
          },
          parts: [
            {
              id: 'part-1',
              sessionID: 'ses-1',
              messageID: 'msg-1',
              type: 'text',
              text: 'hello',
            },
          ],
        },
      ]);

      const { transport, chatEvents, serviceEvents, fetchSnapshot } =
        createTransportWithControllableSnapshot(snapshotWithMessages);

      transport.connect();
      await flushMicrotasks();

      expect(serviceEvents.filter(e => e.type === 'session.created')).toHaveLength(1);
      expect(chatEvents.filter(e => e.type === 'message.updated')).toHaveLength(1);
      expect(chatEvents.filter(e => e.type === 'message.part.updated')).toHaveLength(1);

      // Establish connection with sentinel events only — no replay cursor, so
      // reconnect falls back to the snapshot refetch.
      sendRaw(sentinelStatus());

      const newMockWs = await simulateReconnect(sentinelStatus());
      await flushMicrotasks();

      expect(fetchSnapshot).toHaveBeenCalledTimes(2);
      expect(serviceEvents.filter(e => e.type === 'session.created')).toHaveLength(2);
      expect(chatEvents.filter(e => e.type === 'message.updated')).toHaveLength(2);
      expect(chatEvents.filter(e => e.type === 'message.part.updated')).toHaveLength(2);

      transport.destroy();
      newMockWs.onclose?.({
        code: 1000,
        reason: '',
        wasClean: true,
      } as CloseEvent);
    } finally {
      jest.useRealTimers();
    }
  });

  it('initial connect fetches snapshot once and opens WebSocket', async () => {
    const { transport, serviceEvents, fetchSnapshot } = createTransportWithControllableSnapshot();

    transport.connect();
    await flushPromises();

    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(fetchSnapshot).toHaveBeenCalledWith('ses-1');
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    expect(serviceEvents.filter(e => e.type === 'session.created')).toHaveLength(1);

    transport.destroy();
  });
});

describe('CloudAgentTransport page-seam', () => {
  function createTransportWithPageFetch(
    page: SessionSnapshotPageOutcome | null,
    onError?: (message: string, failure?: SessionSnapshotFailure) => void
  ) {
    const chatEvents: ChatEvent[] = [];
    const serviceEvents: ServiceEvent[] = [];
    const fetchSnapshotPage = jest.fn(() => Promise.resolve(page));
    const onInitialPageLoaded = jest.fn();

    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'test-ticket',
      fetchSnapshot: () => Promise.reject(new Error('legacy fetchSnapshot should not be called')),
      fetchSnapshotPage,
      onInitialPageLoaded,
      websocketBaseUrl: 'ws://localhost:9999',
      onError,
    });

    const transport = factory({
      onChatEvent: event => chatEvents.push(event),
      onServiceEvent: event => serviceEvents.push(event),
    });

    return {
      transport,
      chatEvents,
      serviceEvents,
      fetchSnapshotPage,
      onInitialPageLoaded,
    };
  }

  it('uses fetchSnapshotPage for the initial bounded read and reports the page via onInitialPageLoaded', async () => {
    const page = {
      kind: 'success' as const,
      info: { id: 'ses-1' },
      messages: [],
      nextCursor: 'cursor-A',
      omittedItemCount: 2,
    };
    const { transport, fetchSnapshotPage, onInitialPageLoaded } =
      createTransportWithPageFetch(page);

    transport.connect();
    await flushPromises();

    expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);
    expect(fetchSnapshotPage).toHaveBeenCalledWith('ses-1', {});
    expect(onInitialPageLoaded).toHaveBeenCalledWith(page);

    transport.destroy();
  });

  it('surfaces typed failures on the initial read via onError', async () => {
    const { transport, serviceEvents } = createTransportWithPageFetch({
      kind: 'retryable_failure',
    });

    transport.connect();
    await flushPromises();

    expect(serviceEvents.filter(e => e.type === 'session.created')).toHaveLength(0);
    // The transport still connects the websocket so the user can recover
    // via live events.
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);

    transport.destroy();
  });

  it('passes no typed failure argument for a rejected read with its own message', async () => {
    const onError = jest.fn();
    const page = jest
      .fn<Promise<SessionSnapshotPageOutcome | null>, []>()
      .mockRejectedValue(new Error('Connection lost. Please retry in a moment.'));
    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'test-ticket',
      fetchSnapshot: () => Promise.reject(new Error('legacy fetchSnapshot must not be called')),
      fetchSnapshotPage: page,
      websocketBaseUrl: 'ws://localhost:9999',
      onError,
    });
    const transport = factory({
      onChatEvent: () => undefined,
      onServiceEvent: () => undefined,
    });

    transport.connect();
    await flushPromises();

    expect(onError).toHaveBeenCalledWith('Connection lost. Please retry in a moment.', undefined);

    transport.destroy();
  });

  it('surfaces invalid_data on the initial read via onError and still connects the websocket', async () => {
    const errors: string[] = [];
    const { transport, chatEvents, serviceEvents, onInitialPageLoaded } =
      createTransportWithPageFetch({ kind: 'invalid_data' }, message => errors.push(message));

    transport.connect();
    await flushPromises();

    expect(errors).toEqual(['Session history is unavailable']);
    expect(onInitialPageLoaded).not.toHaveBeenCalled();
    expect(serviceEvents.filter(e => e.type === 'session.created')).toHaveLength(0);
    expect(chatEvents).toHaveLength(0);
    // Terminal typed failures still leave the websocket available so the user
    // can recover via live events; this is the intended transport behavior.
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);

    transport.destroy();
  });

  it('surfaces too_large on the initial read via onError and still connects the websocket', async () => {
    const errors: string[] = [];
    const failures: (SessionSnapshotFailure | undefined)[] = [];
    const { transport, chatEvents, serviceEvents, onInitialPageLoaded } =
      createTransportWithPageFetch({ kind: 'too_large' }, (message, failure) => {
        errors.push(message);
        failures.push(failure);
      });

    transport.connect();
    await flushPromises();

    expect(errors).toEqual(['Session history too large to load']);
    expect(failures).toEqual([{ kind: 'too_large', message: 'Session history too large to load' }]);
    expect(onInitialPageLoaded).not.toHaveBeenCalled();
    expect(serviceEvents.filter(e => e.type === 'session.created')).toHaveLength(0);
    expect(chatEvents).toHaveLength(0);
    // Terminal typed failures still leave the websocket available so the user
    // can recover via live events; this is the intended transport behavior.
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);

    transport.destroy();
  });

  it('replays a failed queued turn from the page without a socket frame', async () => {
    const storage = createMemoryStorage();
    const processor = createChatProcessor(storage);
    const state = createServiceState({ rootSessionId: 'ses-1' });
    const page = {
      kind: 'success' as const,
      ...makeSnapshot({ id: 'ses-1' }),
      nextCursor: null,
      omittedItemCount: 0,
      queuedMessages: [
        {
          messageId: 'msg-queued',
          content: 'Fix the build',
          timestamp: 100,
          terminalFailure: {
            messageId: 'msg-queued',
            status: 'failed',
            delivery: 'queued' as const,
            accepted: false,
            error: 'Workspace setup failed',
            reason: 'workspace_setup_failed',
            timestamp: 120,
          },
        },
        // A settled turn replays as completed; a pending one replays as the
        // queued prompt row the stream's own snapshot sends for it.
        { messageId: 'msg-done', content: '', timestamp: 60, completedAt: 70 },
        { messageId: 'msg-pending', content: 'Next prompt', timestamp: 80 },
      ],
    };
    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'test-ticket',
      fetchSnapshot: () => Promise.reject(new Error('should not be called')),
      fetchSnapshotPage: () => Promise.resolve(page),
      websocketBaseUrl: 'ws://localhost:9999',
    });
    const transport = factory({
      onChatEvent: event => {
        processor.process(event);
      },
      onServiceEvent: event => {
        state.process(event);
        // The session sink materializes the prompt row from the queued event.
        if (event.type === 'cloud.message.queued') {
          processor.synthesizeQueuedUserMessage({
            messageId: event.messageId,
            sessionId: 'ses-1',
            content: event.content,
            createdAt: event.createdAt,
          });
        }
      },
    });

    // The socket never delivers a frame: the page alone must produce both the
    // failed pending entry and the prompt row.
    transport.connect();
    await flushPromises();

    expect(state.getPendingMessages().get('msg-queued')).toMatchObject({
      status: 'failed',
      error: 'Workspace setup failed',
      reason: 'execution',
    });
    expect(storage.getMessageInfo('msg-queued')).toMatchObject({ role: 'user', synthetic: true });
    expect(storage.getParts('msg-queued')).toEqual([
      expect.objectContaining({ type: 'text', text: 'Fix the build' }),
    ]);
    expect(state.getPendingMessages().has('msg-done')).toBe(false);
    expect(state.getPendingMessages().get('msg-pending')).toEqual({ status: 'queued' });
    expect(storage.getMessageInfo('msg-pending')).toMatchObject({ role: 'user', synthetic: true });
    expect(storage.getParts('msg-pending')).toEqual([
      expect.objectContaining({ type: 'text', text: 'Next prompt' }),
    ]);

    transport.destroy();
  });

  it('replays every pending row of the page as the connected snapshot does', async () => {
    const storage = createMemoryStorage();
    const processor = createChatProcessor(storage);
    const state = createServiceState({ rootSessionId: 'ses-1' });
    const page = {
      kind: 'success' as const,
      ...makeSnapshot({ id: 'ses-1' }),
      nextCursor: null,
      omittedItemCount: 0,
      queuedMessages: [
        {
          messageId: 'msg-queued',
          content: 'Queued prompt',
          timestamp: 10,
          delivery: 'queued' as const,
        },
        {
          messageId: 'msg-accepted',
          content: 'Accepted prompt',
          timestamp: 20,
          delivery: 'sent' as const,
        },
        {
          messageId: 'msg-command',
          content: '/review main',
          timestamp: 30,
          delivery: 'sent' as const,
          turnType: 'command' as const,
        },
      ],
    };
    const serviceEvents: ServiceEvent[] = [];
    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'test-ticket',
      fetchSnapshot: () => Promise.reject(new Error('should not be called')),
      fetchSnapshotPage: () => Promise.resolve(page),
      websocketBaseUrl: 'ws://localhost:9999',
    });
    const transport = factory({
      onChatEvent: () => undefined,
      onServiceEvent: event => {
        serviceEvents.push(event);
        state.process(event);
        if (event.type === 'cloud.message.queued') {
          processor.synthesizeQueuedUserMessage({
            messageId: event.messageId,
            sessionId: 'ses-1',
            content: event.content,
            createdAt: event.createdAt,
          });
        }
        // A command is not a prompt: the session removes the synthetic row a
        // queued event materializes once its sent event arrives, so the
        // transcript keeps no duplicate for it. Mirror that here.
        if (event.type === 'cloud.message.sent' && event.turnType === 'command') {
          storage.deleteMessage(event.messageId);
        }
      },
    });

    transport.connect();
    await flushPromises();

    // The page alone emits the pending sequence the connected snapshot sends:
    // queued, then sent for an accepted turn, with the command marker only on
    // that turn's sent event.
    expect(serviceEvents.filter(event => event.type.startsWith('cloud.message.'))).toEqual([
      {
        type: 'cloud.message.queued',
        messageId: 'msg-queued',
        content: 'Queued prompt',
        createdAt: 10,
      },
      {
        type: 'cloud.message.queued',
        messageId: 'msg-accepted',
        content: 'Accepted prompt',
        createdAt: 20,
      },
      { type: 'cloud.message.sent', messageId: 'msg-accepted' },
      {
        type: 'cloud.message.queued',
        messageId: 'msg-command',
        content: '/review main',
        createdAt: 30,
      },
      { type: 'cloud.message.sent', messageId: 'msg-command', turnType: 'command' },
    ]);
    expect(state.getPendingMessages().get('msg-queued')).toEqual({ status: 'queued' });
    // A sent row is the active turn, so its queued entry gives way to it.
    expect(state.getPendingMessages().has('msg-accepted')).toBe(false);
    expect(state.getActiveMessageId()).toBe('msg-command');
    expect(storage.getMessageInfo('msg-queued')).toMatchObject({ role: 'user', synthetic: true });
    expect(storage.getParts('msg-queued')).toEqual([
      expect.objectContaining({ type: 'text', text: 'Queued prompt' }),
    ]);
    // The command's synthetic row is gone by the time its sent event settles.
    expect(storage.getMessageInfo('msg-command')).toBeUndefined();

    transport.destroy();
  });

  it('does not restate a page turn after the live replay already settled it', async () => {
    // A page can settle after the socket delivered events: its own turns are a
    // moment behind them. Restating one would put the queued badge back on a
    // turn the live replay already finished.
    const storage = createMemoryStorage();
    const processor = createChatProcessor(storage);
    const state = createServiceState({ rootSessionId: 'ses-1' });
    const serviceEvents: ServiceEvent[] = [];
    const page = {
      kind: 'success' as const,
      ...makeSnapshot({ id: 'ses-1' }),
      nextCursor: null,
      omittedItemCount: 0,
      queuedMessages: [
        {
          messageId: 'msg-late',
          content: 'Late prompt',
          timestamp: 10,
          delivery: 'queued' as const,
        },
      ],
    };
    // The read is held so the socket can speak first: the retry path is what
    // carries a page into a connection that already has live state.
    const heldPage = deferred<SessionSnapshotPageOutcome | null>();
    let reads = 0;
    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'test-ticket',
      fetchSnapshot: () => Promise.reject(new Error('should not be called')),
      fetchSnapshotPage: () => {
        reads += 1;
        // The first read fails so the socket opens without a page; the retry
        // then carries the page that describes the turn the socket settled.
        return reads === 1 ? Promise.reject(new Error('history read failed')) : heldPage.promise;
      },
      websocketBaseUrl: 'ws://localhost:9999',
    });
    const transport = factory({
      onChatEvent: () => undefined,
      onServiceEvent: event => {
        serviceEvents.push(event);
        state.process(event);
        if (event.type === 'cloud.message.queued') {
          processor.synthesizeQueuedUserMessage({
            messageId: event.messageId,
            sessionId: 'ses-1',
            content: event.content,
            createdAt: event.createdAt,
          });
        }
      },
    });

    // The retry timer is what carries a page into a connection that already has
    // live state, so time is controlled: only this test needs it.
    jest.useFakeTimers();
    try {
      transport.connect();
      // Flush the rejected first read and the ticket, which opens the socket.
      await jest.advanceTimersByTimeAsync(0);
      // The socket speaks first and settles the turn.
      mockWs.onmessage?.({
        data: JSON.stringify({
          eventId: 1,
          sessionId: 'ses-1',
          streamEventType: 'connected',
          timestamp: '2026-10-23T09:00:00Z',
          data: { sessionStatus: { type: 'idle' } },
        }),
      } as MessageEvent);
      mockWs.onmessage?.({
        data: JSON.stringify({
          eventId: 2,
          sessionId: 'ses-1',
          streamEventType: 'cloud.message.completed',
          timestamp: '2026-10-23T09:00:01Z',
          data: { messageId: 'msg-late' },
        }),
      } as MessageEvent);
      await jest.advanceTimersByTimeAsync(0);

      // The retry timer fires and asks for the page now that live state exists.
      const retry = jest.advanceTimersByTimeAsync(500);
      heldPage.resolve(page);
      await retry;
      expect(reads).toBeGreaterThan(1);

      // The page must not put the turn back.
      expect(serviceEvents.filter(event => event.type === 'cloud.message.queued')).toEqual([]);
      expect(state.getPendingMessages().has('msg-late')).toBe(false);
      expect(storage.getMessageInfo('msg-late')).toBeUndefined();
    } finally {
      jest.useRealTimers();
      transport.destroy();
    }
  });

  it('falls back to fetchSnapshot when fetchSnapshotPage is not provided', async () => {
    const chatEvents: ChatEvent[] = [];
    const serviceEvents: ServiceEvent[] = [];
    const fetchSnapshot = jest.fn(() => Promise.resolve(emptySnapshot));

    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'test-ticket',
      fetchSnapshot,
      websocketBaseUrl: 'ws://localhost:9999',
    });

    const transport = factory({
      onChatEvent: event => chatEvents.push(event),
      onServiceEvent: event => serviceEvents.push(event),
    });

    transport.connect();
    await flushPromises();

    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(serviceEvents.filter(e => e.type === 'session.created')).toHaveLength(1);

    transport.destroy();
  });

  it('reconnect (no eventId) uses fetchSnapshotPage and does NOT fire onInitialPageLoaded', async () => {
    jest.useFakeTimers();
    try {
      // Microtask-based flush that works under jest.useFakeTimers()
      // (the top-level flushPromises uses setTimeout and hangs).
      async function flushMicrotasks(): Promise<void> {
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
        }
      }

      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: 'cursor-A',
        omittedItemCount: 0,
      };
      const fetchSnapshotPage = jest.fn().mockResolvedValue(page);
      const onInitialPageLoaded = jest.fn();
      const chatEvents: ChatEvent[] = [];
      const serviceEvents: ServiceEvent[] = [];

      const factory = createCloudAgentTransport({
        sessionId: cloudAgentId('ses-1'),
        kiloSessionId: kiloId('ses-1'),
        api: createMockApi(),
        getTicket: () => 'test-ticket',
        fetchSnapshot: () => Promise.reject(new Error('should not be called')),
        fetchSnapshotPage,
        onInitialPageLoaded,
        websocketBaseUrl: 'ws://localhost:9999',
      });

      const transport = factory({
        onChatEvent: event => chatEvents.push(event),
        onServiceEvent: event => serviceEvents.push(event),
      });

      transport.connect();
      await flushMicrotasks();
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);

      // Establish the first connection with a sentinel (eventId: 0) so the
      // connection marks itself `connected` without advancing the replay
      // cursor. That is what the production path looks like when the very
      // first frame on a fresh socket is a status heartbeat.
      const sentinel: CloudAgentEvent = {
        eventId: 0,
        executionId: null,
        sessionId: 'ses-1',
        streamEventType: 'kilocode',
        timestamp: new Date().toISOString(),
        data: {
          type: 'session.status',
          properties: { sessionID: 'ses-1', status: { type: 'busy' } },
        },
      };
      sendRaw(sentinel);

      // Trigger an unexpected disconnect on the first socket.
      mockWs.onclose?.({
        code: 1006,
        reason: '',
        wasClean: false,
      } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();

      const newMockWs = webSocketConstructor.mock.results.at(-1)?.value as MockWebSocket;
      newMockWs.onopen?.(new Event('open'));
      // Send a sentinel on the new socket: the connection marks itself
      // reconnected, then `onReconnected` falls back to `fetchSnapshotPage`
      // because `lastEventId` is still null.
      newMockWs.onmessage?.({ data: JSON.stringify(sentinel) } as MessageEvent);
      await flushMicrotasks();
      await flushMicrotasks();

      // fetchSnapshotPage was called again (initial + reconnect), but
      // onInitialPageLoaded is still 1 — reconnect must never reset the
      // user's older-pages cursor back to the latest 50.
      expect(fetchSnapshotPage.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  describe('watermark cursor', () => {
    it('uses fromId=0 on first connect when the page carries a watermark (closes materialization gap)', async () => {
      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' } as const,
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
        watermarkEventId: 42,
      };
      const { transport } = createTransportWithPageFetch(page);

      transport.connect();
      await flushPromises();

      expect(webSocketConstructor).toHaveBeenCalledTimes(1);
      const wsUrl = String(webSocketConstructor.mock.calls[0]?.[0]);
      // A present watermark seeds lastEventId=0 so the DO replays every
      // stored event from the beginning — not fromId=42, which could skip
      // events not yet materialized into the SessionIngest page.
      expect(wsUrl).toContain('fromId=0');
      expect(wsUrl).not.toContain('replay=false');

      transport.destroy();
    });

    it('uses replay=false on first connect when the page has no watermark', async () => {
      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' } as const,
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      };
      const { transport } = createTransportWithPageFetch(page);

      transport.connect();
      await flushPromises();

      expect(webSocketConstructor).toHaveBeenCalledTimes(1);
      const wsUrl = String(webSocketConstructor.mock.calls[0]?.[0]);
      expect(wsUrl).toContain('replay=false');
      expect(wsUrl).not.toContain('fromId');

      transport.destroy();
    });

    it('uses fromId with watermark null on reconnect when wire events have set lastEventId', async () => {
      jest.useFakeTimers();
      try {
        async function flushMicrotasks(): Promise<void> {
          for (let i = 0; i < 10; i++) {
            await Promise.resolve();
          }
        }

        const page = {
          kind: 'success' as const,
          info: { id: 'ses-1' } as const,
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
          watermarkEventId: 10,
        };
        const fetchSnapshotPage = jest.fn().mockResolvedValue(page);

        const chatEvents: ChatEvent[] = [];
        const serviceEvents: ServiceEvent[] = [];
        const factory = createCloudAgentTransport({
          sessionId: cloudAgentId('ses-1'),
          kiloSessionId: kiloId('ses-1'),
          api: createMockApi(),
          getTicket: () => 'test-ticket',
          fetchSnapshot: () => Promise.reject(new Error('should not be called')),
          fetchSnapshotPage,
          websocketBaseUrl: 'ws://localhost:9999',
        });

        const transport = factory({
          onChatEvent: event => chatEvents.push(event),
          onServiceEvent: event => serviceEvents.push(event),
        });

        transport.connect();
        await flushMicrotasks();

        // Verify first connect used fromId=0 (the watermark seeds
        // lastEventId=0 so the DO replays all stored events).
        const firstUrl = String(webSocketConstructor.mock.calls[0]?.[0]);
        expect(firstUrl).toContain('fromId=0');

        const establish = {
          eventId: 55,
          executionId: null,
          sessionId: 'ses-1',
          streamEventType: 'kilocode',
          timestamp: new Date().toISOString(),
          data: {
            type: 'session.status',
            properties: { sessionID: 'ses-1', status: { type: 'busy' } },
          },
        };
        sendRaw(establish);

        mockWs.onclose?.({
          code: 1006,
          reason: '',
          wasClean: false,
        } as CloseEvent);
        jest.advanceTimersByTime(2000);
        await flushMicrotasks();

        const reconnectUrl = String(webSocketConstructor.mock.calls.at(-1)?.[0]);
        // Reconnect must use the live cursor (55), not the stale watermark (10)
        expect(reconnectUrl).toContain('fromId=55');
        // fetchSnapshotPage must NOT be called on reconnect when a cursor exists
        // because the socket replays missed events via fromId
        expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);

        transport.destroy();
      } finally {
        jest.useRealTimers();
      }
    });

    it('reconnect on a watermarked page with only sentinel events uses fromId=0 to close the materialization gap', async () => {
      jest.useFakeTimers();
      try {
        async function flushMicrotasks(): Promise<void> {
          for (let i = 0; i < 10; i++) {
            await Promise.resolve();
          }
        }

        const page = {
          kind: 'success' as const,
          info: { id: 'ses-1' } as const,
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
          watermarkEventId: 42,
        };
        const fetchSnapshotPage = jest.fn().mockResolvedValue(page);

        const chatEvents: ChatEvent[] = [];
        const serviceEvents: ServiceEvent[] = [];
        const factory = createCloudAgentTransport({
          sessionId: cloudAgentId('ses-1'),
          kiloSessionId: kiloId('ses-1'),
          api: createMockApi(),
          getTicket: () => 'test-ticket',
          fetchSnapshot: () => Promise.reject(new Error('should not be called')),
          fetchSnapshotPage,
          websocketBaseUrl: 'ws://localhost:9999',
        });

        const transport = factory({
          onChatEvent: event => chatEvents.push(event),
          onServiceEvent: event => serviceEvents.push(event),
        });

        transport.connect();
        await flushMicrotasks();

        // Verify first connect used fromId=0 (the watermark seeds
        // lastEventId=0 so the DO replays all stored events, closing
        // the materialization gap).
        const firstUrl = String(webSocketConstructor.mock.calls[0]?.[0]);
        expect(firstUrl).toContain('fromId=0');
        expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);

        // Send only sentinel events (eventId: 0) — they do NOT advance the
        // live cursor, so lastEventId stays at 0.
        const sentinel: CloudAgentEvent = {
          eventId: 0,
          executionId: null,
          sessionId: 'ses-1',
          streamEventType: 'kilocode',
          timestamp: new Date().toISOString(),
          data: {
            type: 'session.status',
            properties: { sessionID: 'ses-1', status: { type: 'busy' } },
          },
        };
        sendRaw(sentinel);

        mockWs.onclose?.({
          code: 1006,
          reason: '',
          wasClean: false,
        } as CloseEvent);
        jest.advanceTimersByTime(2000);
        await flushMicrotasks();

        const reconnectUrl = String(webSocketConstructor.mock.calls.at(-1)?.[0]);
        // Reconnect uses fromId=0 because sentinel events never advance
        // lastEventId past 0. The DO replays all stored events again.
        expect(reconnectUrl).toContain('fromId=0');
        expect(reconnectUrl).not.toContain('replay=false');

        // No second page fetch — lastEventId (0) is not null, so
        // onReconnected skips the snapshot fallback path entirely.
        expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);

        transport.destroy();
      } finally {
        jest.useRealTimers();
      }
    });

    it('delivers all events when the watermark is ahead of the page materialization', async () => {
      // Regression: when the Cloud Agent DO event-log watermark leads the
      // SessionIngest history page, events between the page's last
      // materialized event and the watermark must not be skipped.
      //
      // Setup: page with watermark=10, messages that represent content
      // from events 1–5 only. The DO replays all events via fromId=0.
      // Events 6–10 (the gap) must reach the sink.
      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' } as const,
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
        watermarkEventId: 10,
      };
      const { transport, serviceEvents } = createTransportWithPageFetch(page);

      transport.connect();
      await flushPromises();

      // Verify the first connect uses fromId=0 so the DO replays all
      // stored events from the beginning, covering the materialization gap.
      const wsUrl = String(webSocketConstructor.mock.calls[0]?.[0]);
      expect(wsUrl).toContain('fromId=0');

      sendRaw(createEvent('connected', {}));
      const serviceCountBefore = serviceEvents.length;

      // Simulate the DO replaying events 1–10 (fromId=0 replays everything).
      // Each event has a unique observable tag so we can identify which
      // events reached the sink.
      for (let id = 1; id <= 10; id++) {
        sendRaw({
          eventId: id,
          executionId: null,
          sessionId: 'ses-1',
          streamEventType: 'kilocode',
          timestamp: new Date().toISOString(),
          data: {
            type: 'session.status',
            properties: {
              sessionID: 'ses-1',
              status: { type: 'retry', attempt: id, message: `event-${id}`, next: id + 1 },
            },
          },
        });
      }

      const deliveredIds = serviceEvents
        .slice(serviceCountBefore)
        .filter(
          (
            e
          ): e is Extract<ServiceEvent, { type: 'session.status' }> & {
            status: Extract<SessionStatus, { type: 'retry' }>;
          } => {
            if (e.type !== 'session.status') return false;
            return e.status.type === 'retry';
          }
        )
        .map(e => e.status.attempt)
        .sort((a, b) => a - b);

      // Every event 1–10 must be delivered. The dedupe with lastEventId=0
      // must not drop any of them. If the old watermark-as-cursor behavior
      // were still in place, events 6–10 would be dropped (eventId ≤ 10).
      expect(deliveredIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

      transport.destroy();
    });
  });
});

describe('CloudAgentTransport snapshot read recovery', () => {
  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  }

  const sentinel: CloudAgentEvent = {
    eventId: 0,
    executionId: null,
    sessionId: 'ses-1',
    streamEventType: 'kilocode',
    timestamp: new Date().toISOString(),
    data: {
      type: 'session.status',
      properties: { sessionID: 'ses-1', status: { type: 'busy' } },
    },
  };

  function createSnapshotTransport(options: {
    fetchSnapshotPage?: jest.Mock;
    fetchSnapshot?: jest.Mock;
  }) {
    const errors: string[] = [];
    const serviceEvents: ServiceEvent[] = [];
    const onInitialPageLoaded = jest.fn();
    const transport = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket: () => 'test-ticket',
      fetchSnapshot:
        options.fetchSnapshot ??
        (() => Promise.reject(new Error('legacy snapshot should not run'))),
      ...(options.fetchSnapshotPage ? { fetchSnapshotPage: options.fetchSnapshotPage } : {}),
      onInitialPageLoaded,
      websocketBaseUrl: 'ws://localhost:9999',
      onError: message => errors.push(message),
    })({
      onChatEvent: () => undefined,
      onServiceEvent: event => serviceEvents.push(event),
    });
    return { transport, errors, serviceEvents, onInitialPageLoaded };
  }

  function newestSocket(): MockWebSocket {
    return webSocketConstructor.mock.results.at(-1)?.value as MockWebSocket;
  }

  /** Establish the first socket, drop it, and let the transport reconnect. */
  async function reconnectWithoutCursor(): Promise<void> {
    sendRaw(sentinel);
    mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
    jest.advanceTimersByTime(2000);
    await flushMicrotasks();
    const nextSocket = newestSocket();
    nextSocket.onopen?.(new Event('open'));
    nextSocket.onmessage?.({ data: JSON.stringify(sentinel) } as MessageEvent);
    await flushMicrotasks();
  }

  it('opens the socket when the initial page read rejects and replays the page once it retries', async () => {
    jest.useFakeTimers();
    try {
      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      };
      const fetchSnapshotPage = jest
        .fn()
        .mockRejectedValueOnce(new Error('Connection lost. Please retry in a moment.'))
        .mockResolvedValueOnce(page);
      const { transport, errors, serviceEvents, onInitialPageLoaded } = createSnapshotTransport({
        fetchSnapshotPage,
      });

      transport.connect();
      await flushMicrotasks();

      expect(errors).toEqual(['Connection lost. Please retry in a moment.']);
      expect(webSocketConstructor).toHaveBeenCalledTimes(1);
      expect(String(webSocketConstructor.mock.calls[0]?.[0])).toContain('replay=false');
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(0);

      jest.advanceTimersByTime(500);
      await flushMicrotasks();

      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);
      expect(onInitialPageLoaded).toHaveBeenCalledWith(page);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports one error for the whole retry budget and keeps the socket open', async () => {
    jest.useFakeTimers();
    try {
      const fetchSnapshotPage = jest.fn(() => Promise.reject(new Error('Connection lost.')));
      const { transport, errors } = createSnapshotTransport({ fetchSnapshotPage });

      transport.connect();
      await flushMicrotasks();

      for (let attempt = 0; attempt < 4; attempt++) {
        jest.advanceTimersByTime(5000);
        await flushMicrotasks();
      }

      // The first read plus the three bounded retries, one report.
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(4);
      expect(errors).toEqual(['Connection lost.']);
      expect(webSocketConstructor).toHaveBeenCalledTimes(1);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads a malformed snapshot page once and reports it as unavailable history', async () => {
    jest.useFakeTimers();
    try {
      const cloudAgentWorkspaceId = 'workspace_' + 'w'.repeat(12);
      const fetchCloudSnapshotPage = jest.fn(() =>
        Promise.resolve({ kind: 'success', info: { id: 123 }, messages: 'nope' })
      );
      const errors: string[] = [];
      const serviceEvents: ServiceEvent[] = [];
      const onInitialPageLoaded = jest.fn();
      const transport = createCloudAgentTransport({
        sessionId: cloudAgentId(cloudAgentWorkspaceId),
        kiloSessionId: kiloId('ses-1'),
        api: createMockApi(),
        getTicket: () => 'test-ticket',
        fetchCloudSnapshotPage,
        onInitialPageLoaded,
        websocketBaseUrl: 'ws://localhost:9999',
        onError: message => errors.push(message),
      })({
        onChatEvent: () => undefined,
        onServiceEvent: event => serviceEvents.push(event),
      });

      transport.connect();
      await flushMicrotasks();

      // Cover the full retry window: a malformed page is terminal, so the
      // read must not be repeated.
      for (let attempt = 0; attempt < 4; attempt++) {
        jest.advanceTimersByTime(5000);
        await flushMicrotasks();
      }

      expect(fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);
      expect(errors).toEqual(['Session history is unavailable']);
      expect(onInitialPageLoaded).not.toHaveBeenCalled();
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(0);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('records, without rows, the reseed a reconnect dispatches on a workspace session', async () => {
    jest.useFakeTimers();
    try {
      const cloudAgentWorkspaceId = 'workspace_' + 'w'.repeat(12);
      const page = {
        kind: 'success' as const,
        info: { id: cloudAgentWorkspaceId },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
        updateCursor: 5,
        totalCostMicrodollars: 0,
      };
      const fetchCloudSnapshotPage = jest
        .fn()
        .mockRejectedValueOnce(new Error('Connection lost.'))
        .mockRejectedValueOnce(new Error('Connection lost.'))
        .mockResolvedValueOnce(page);
      const chatEvents: ChatEvent[] = [];
      const serviceEvents: ServiceEvent[] = [];
      const onInitialPageLoaded = jest.fn();
      const transport = createCloudAgentTransport({
        sessionId: cloudAgentId(cloudAgentWorkspaceId),
        kiloSessionId: kiloId('ses-1'),
        api: createMockApi(),
        getTicket: () => 'test-ticket',
        fetchCloudSnapshotPage,
        onInitialPageLoaded,
        websocketBaseUrl: 'ws://localhost:9999',
      })({
        onChatEvent: event => chatEvents.push(event),
        onServiceEvent: event => serviceEvents.push(event),
      });

      transport.connect();
      await flushMicrotasks();

      const nextSocketValue = (data: string): void => {
        mockWs.onmessage?.({ data } as MessageEvent);
      };

      // Initial read failed; the retry chain is armed with no page recorded.
      expect(onInitialPageLoaded).not.toHaveBeenCalled();

      // Advance to just before the 500ms backoff so the armed retry has not
      // dispatched yet.
      jest.advanceTimersByTime(499);
      await flushMicrotasks();
      expect(fetchCloudSnapshotPage).toHaveBeenCalledTimes(1);

      // The connected hooks fire from the first onmessage, not onopen: mark
      // the first socket connected so the next open runs onReconnected with
      // the cancel-and-dispatch path.
      nextSocketValue(
        JSON.stringify({
          eventId: 0,
          executionId: null,
          sessionId: cloudAgentWorkspaceId,
          streamEventType: 'kilocode',
          timestamp: new Date().toISOString(),
          data: {
            type: 'session.status',
            properties: { sessionID: 'ses-1', status: { type: 'busy' } },
          },
        })
      );

      // A transparent reconnect cancels the chain mid-read and dispatches its
      // own record-only read, which lands the page: no session.created rows,
      // no bounded-page replay over the socket replay.
      mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();
      const nextSocket = newestSocket();
      nextSocket.onopen?.(new Event('open'));
      nextSocket.onmessage?.({
        data: JSON.stringify({
          eventId: 1,
          cursor: 7,
          executionId: null,
          sessionId: cloudAgentWorkspaceId,
          streamEventType: 'kilocode',
          timestamp: new Date().toISOString(),
          data: {
            type: 'session.status',
            properties: { sessionID: 'ses-1', status: { type: 'busy' } },
          },
        }),
      } as MessageEvent);
      await flushMicrotasks();

      // The reseed dispatch is the third fetch: it records the page
      // (onInitialPageLoaded fires) without replaying rows — no
      // session.created, no message rows over the socket's own replay.
      expect(fetchCloudSnapshotPage).toHaveBeenCalledTimes(3);
      // The manager receives the projected page: the wire `source` is gone and
      // the version is explicit, so the seed can tell a v1 page from v2.
      expect(onInitialPageLoaded).toHaveBeenCalledWith({ ...page, sourceVersion: 'v1' });
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(0);
      // One sentinel per socket — the pre-close mark and the reconnect's wire
      // event — both delivered to the service sink.
      expect(serviceEvents.filter(event => event.type === 'session.status')).toHaveLength(2);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('applies a no-cursor reconnect catch-up page and arms a new retry chain after it', async () => {
    jest.useFakeTimers();
    try {
      const initial = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: 'cursor-A',
        omittedItemCount: 0,
      };
      const reconnectPage = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: 'cursor-A',
        omittedItemCount: 0,
      };
      const fetchSnapshotPage = jest
        .fn()
        .mockResolvedValueOnce(initial)
        .mockRejectedValueOnce(new Error('Network failure'))
        .mockResolvedValueOnce(reconnectPage);
      const { transport, errors, serviceEvents, onInitialPageLoaded } = createSnapshotTransport({
        fetchSnapshotPage,
      });

      transport.connect();
      await flushMicrotasks();
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);

      await reconnectWithoutCursor();

      expect(errors).toEqual(['Network failure']);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);

      jest.advanceTimersByTime(500);
      await flushMicrotasks();

      expect(fetchSnapshotPage).toHaveBeenCalledTimes(3);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(2);
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('replaces an armed initial retry with a record-only seed on a cursor reconnect', async () => {
    jest.useFakeTimers();
    try {
      const retryPage = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      };
      const fetchSnapshotPage = jest
        .fn()
        .mockRejectedValueOnce(new Error('Connection lost. Please retry in a moment.'))
        .mockRejectedValueOnce(new Error('Connection lost. Please retry in a moment.'))
        .mockResolvedValueOnce(retryPage);
      const { transport, errors, serviceEvents, onInitialPageLoaded } = createSnapshotTransport({
        fetchSnapshotPage,
      });

      transport.connect();
      await flushMicrotasks();

      expect(errors).toEqual(['Connection lost. Please retry in a moment.']);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(0);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(1);

      // A wire event with a real id advances the cursor. reconnectWithoutCursor
      // advances 2000ms, past the first 500ms backoff: the armed retry fires
      // and drops its page (nothing recorded yet), then the reconnect notices
      // the cancelled chain and dispatches its own record-only read.
      sendRaw({ ...sentinel, eventId: 55 });
      await reconnectWithoutCursor();

      expect(String(webSocketConstructor.mock.calls.at(-1)?.[0])).toContain('fromId=55');

      // The reconnect's own best-effort read fired.
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(3);

      // Its page seeds the manager without replaying rows: session.created
      // stays at 0, onInitialPageLoaded fires once with the fresh page.
      jest.advanceTimersByTime(10000);
      await flushMicrotasks();

      expect(fetchSnapshotPage).toHaveBeenCalledTimes(3);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(0);
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
      expect(onInitialPageLoaded).toHaveBeenCalledWith(retryPage);
      expect(errors).toEqual(['Connection lost. Please retry in a moment.']);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('records a superseded page whose read belonged to a record-only retry chain', async () => {
    jest.useFakeTimers();
    try {
      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: 'cursor-B',
        omittedItemCount: 0,
      };
      let resolvePending: (read: SessionSnapshotPageOutcome | null) => void = () => undefined;
      const pendingRead = new Promise<SessionSnapshotPageOutcome | null>(resolve => {
        resolvePending = resolve;
      });
      const fetchSnapshotPage = jest
        .fn()
        // The initial read fails and arms the replay chain.
        .mockRejectedValueOnce(new Error('Connection lost.'))
        // That chain's retry fires during the reconnect and fails too.
        .mockRejectedValueOnce(new Error('Connection lost.'))
        // The reconnect's record-only read fails and arms a record-only chain.
        .mockRejectedValueOnce(new Error('Connection lost.'))
        // The record-only chain's timer read stays in flight.
        .mockReturnValueOnce(pendingRead);
      const { transport, serviceEvents, onInitialPageLoaded } = createSnapshotTransport({
        fetchSnapshotPage,
      });

      transport.connect();
      await flushMicrotasks();
      sendRaw({ ...sentinel, eventId: 55 });
      await reconnectWithoutCursor();
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(3);
      expect(onInitialPageLoaded).not.toHaveBeenCalled();

      // The record-only chain arms and its timer read hangs.
      jest.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(4);

      // A newer reconnect supersedes that in-flight read.
      mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();
      const newerSocket = newestSocket();
      newerSocket.onopen?.(new Event('open'));
      newerSocket.onmessage?.({ data: JSON.stringify(sentinel) } as MessageEvent);
      await flushMicrotasks();

      resolvePending(page);
      await flushMicrotasks();

      // The superseded page still seeds the manager: its older-pages cursor and
      // queued turns are the only seed this connection gets, and its rows stay
      // out of the newer live replay. One rule covers every catch-up path.
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
      expect(onInitialPageLoaded).toHaveBeenCalledWith(page);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(0);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('records a catch-up read denied by a newer reconnect without replaying rows', async () => {
    jest.useFakeTimers();
    try {
      const stalePage = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      };
      let resolveRetryRead: (outcome: SessionSnapshotPageOutcome | null) => void = () => undefined;
      const pendingRetryRead = new Promise<SessionSnapshotPageOutcome | null>(resolve => {
        resolveRetryRead = resolve;
      });
      const fetchSnapshotPage = jest
        .fn()
        .mockRejectedValueOnce(new Error('Connection lost.'))
        .mockReturnValueOnce(pendingRetryRead);
      const { transport, errors, serviceEvents, onInitialPageLoaded } = createSnapshotTransport({
        fetchSnapshotPage,
      });

      transport.connect();
      await flushMicrotasks();

      jest.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);

      // The retry read is in flight. Reconnect with a replay cursor: the
      // reconnect's cancel invalidates that read even though it has not
      // settled.
      sendRaw({ ...sentinel, eventId: 55 });
      mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();
      const nextSocket = newestSocket();
      nextSocket.onopen?.(new Event('open'));
      nextSocket.onmessage?.({ data: JSON.stringify(sentinel) } as MessageEvent);
      await flushMicrotasks();

      expect(String(webSocketConstructor.mock.calls.at(-1)?.[0])).toContain('fromId=55');
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);

      resolveRetryRead(stalePage);
      await flushMicrotasks();

      // The stale page is recorded so the manager still seeds its
      // older-messages cursor and queued-turn rows, but its message rows are
      // not re-emitted over the newer live replay: no session.created, no
      // page rows. The read failure itself keeps its one error report.
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(0);
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
      expect(onInitialPageLoaded).toHaveBeenCalledWith(stalePage);
      expect(errors).toEqual(['Connection lost.']);

      // The dropped read schedules no new fetch: the newer connection owns
      // catch-up through its socket replay.
      jest.advanceTimersByTime(8000);
      await flushMicrotasks();
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries a rejected reconnect catch-up read and replays its page without resetting the older-pages cursor', async () => {
    jest.useFakeTimers();
    try {
      const initial = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: 'cursor-A',
        omittedItemCount: 0,
      };
      const reconnectPage = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: 'cursor-A',
        omittedItemCount: 0,
      };
      const fetchSnapshotPage = jest
        .fn()
        .mockResolvedValueOnce(initial)
        .mockRejectedValueOnce(new Error('Network failure'))
        .mockResolvedValueOnce(reconnectPage);
      const { transport, errors, serviceEvents, onInitialPageLoaded } = createSnapshotTransport({
        fetchSnapshotPage,
      });

      transport.connect();
      await flushMicrotasks();
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);

      await reconnectWithoutCursor();

      expect(errors).toEqual(['Network failure']);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);

      jest.advanceTimersByTime(500);
      await flushMicrotasks();

      expect(fetchSnapshotPage).toHaveBeenCalledTimes(3);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(2);
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries a rejected reconnect catch-up read on the legacy snapshot seam', async () => {
    jest.useFakeTimers();
    try {
      const snapshot: SessionSnapshot = { info: { id: 'ses-1' }, messages: [] };
      const fetchSnapshot = jest
        .fn()
        .mockResolvedValueOnce(snapshot)
        .mockRejectedValueOnce(new Error('Network failure'))
        .mockResolvedValueOnce(snapshot);
      const { transport, errors, serviceEvents } = createSnapshotTransport({ fetchSnapshot });

      transport.connect();
      await flushMicrotasks();
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);

      await reconnectWithoutCursor();

      expect(errors).toEqual(['Network failure']);

      jest.advanceTimersByTime(500);
      await flushMicrotasks();

      expect(fetchSnapshot).toHaveBeenCalledTimes(3);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(2);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not regress a live replay cursor when a retried page lands late', async () => {
    jest.useFakeTimers();
    try {
      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
        watermarkEventId: 42,
      };
      const fetchSnapshotPage = jest
        .fn()
        .mockRejectedValueOnce(new Error('Connection lost.'))
        .mockResolvedValueOnce(page);
      const { transport } = createSnapshotTransport({ fetchSnapshotPage });

      transport.connect();
      await flushMicrotasks();
      expect(String(webSocketConstructor.mock.calls[0]?.[0])).toContain('replay=false');

      sendRaw({
        ...sentinel,
        eventId: 55,
      });

      jest.advanceTimersByTime(500);
      await flushMicrotasks();

      mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();

      // Live events advanced the cursor past the page's watermark, so a
      // reconnect continues from 55 instead of restarting at 0.
      expect(String(webSocketConstructor.mock.calls.at(-1)?.[0])).toContain('fromId=55');

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('records the initial page once when a reconnect catch-up wins the race', async () => {
    jest.useFakeTimers();
    try {
      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      };
      // The initial retry stays in flight while the socket reconnects and its
      // catch-up read lands first.
      let resolveInitialRetry: (page: SessionSnapshotPageOutcome | null) => void = () => undefined;
      const pendingInitialRetry = new Promise<SessionSnapshotPageOutcome | null>(resolve => {
        resolveInitialRetry = resolve;
      });
      const fetchSnapshotPage = jest
        .fn()
        .mockRejectedValueOnce(new Error('Connection lost.'))
        .mockReturnValueOnce(pendingInitialRetry)
        .mockResolvedValueOnce(page);
      const { transport, serviceEvents, onInitialPageLoaded } = createSnapshotTransport({
        fetchSnapshotPage,
      });

      transport.connect();
      await flushMicrotasks();
      jest.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);

      await reconnectWithoutCursor();

      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);

      resolveInitialRetry(page);
      await flushMicrotasks();

      // The reconnect invalidated the initial read that was still in flight:
      // the transport does not apply two catch-up reads. The manager already
      // holds the reconnect's page, so nothing re-replays and the
      // older-pages cursor never moves.
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);
      expect(onInitialPageLoaded).toHaveBeenCalledTimes(1);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a terminal typed reconnect catch-up outcome off the error channel', async () => {
    jest.useFakeTimers();
    try {
      const initial = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      };
      const fetchSnapshotPage = jest
        .fn()
        .mockResolvedValueOnce(initial)
        .mockResolvedValue({ kind: 'too_large' });
      const { transport, errors, serviceEvents } = createSnapshotTransport({ fetchSnapshotPage });

      transport.connect();
      await flushMicrotasks();
      expect(errors).toEqual([]);

      await reconnectWithoutCursor();

      // History that can never be loaded is not a new failure on every
      // reconnect; the initial open already reported it.
      expect(errors).toEqual([]);
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);
      expect(fetchSnapshotPage).toHaveBeenCalledTimes(2);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries a typed retryable failure on the initial read', async () => {
    jest.useFakeTimers();
    try {
      const page = {
        kind: 'success' as const,
        info: { id: 'ses-1' },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      };
      const fetchSnapshotPage = jest
        .fn()
        .mockResolvedValueOnce({ kind: 'retryable_failure' })
        .mockResolvedValueOnce(page);
      const { transport, errors, serviceEvents } = createSnapshotTransport({ fetchSnapshotPage });

      transport.connect();
      await flushMicrotasks();

      expect(errors).toEqual(['Session history temporarily unavailable']);
      expect(webSocketConstructor).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(500);
      await flushMicrotasks();

      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('CloudAgentTransport event delivery and replay cursor', () => {
  function eventWithId(eventId: number): CloudAgentEvent {
    return {
      eventId,
      executionId: null,
      sessionId: 'ses-1',
      streamEventType: 'kilocode',
      timestamp: new Date().toISOString(),
      data: {
        type: 'session.error',
        properties: { sessionID: 'ses-1', error: 'test error' },
      },
    };
  }

  it('delivers same event ID rebroadcasts (entity upsert updates)', async () => {
    const { transport, serviceEvents, chatEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();

    const serviceCountBefore = serviceEvents.length;
    const chatCountBefore = chatEvents.length;

    // First delivery sets the cursor. A second frame with the same eventId is
    // how the DO broadcasts message.part.updated after an entity upsert
    // (pending → running → completed keep the same stored row id).
    sendRaw(eventWithId(5));
    sendRaw(eventWithId(5));

    expect(serviceEvents.length).toBe(serviceCountBefore + 2);

    sendRaw({
      eventId: 5,
      executionId: null,
      sessionId: 'ses-1',
      streamEventType: 'kilocode',
      timestamp: new Date().toISOString(),
      data: {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'part-tool-1',
            sessionID: 'ses-1',
            messageID: 'msg-1',
            type: 'tool',
            callID: 'call-1',
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: 'pwd' },
              output: '/tmp',
              title: 'pwd',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
        },
      },
    });

    const toolUpdates = chatEvents
      .slice(chatCountBefore)
      .filter(e => e.type === 'message.part.updated');
    expect(toolUpdates).toHaveLength(1);
    expect(toolUpdates[0]).toMatchObject({
      type: 'message.part.updated',
      part: {
        tool: 'bash',
        state: { status: 'completed', input: { command: 'pwd' } },
      },
    });

    transport.destroy();
  });

  it('delivers the part update event time to the sink', async () => {
    const { transport, chatEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();

    const part = {
      id: 'part-tool-1',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'task',
      state: { status: 'running', input: {}, time: { start: 1 } },
    };
    sendRaw(kilocode('message.part.updated', { part, time: 1_772_214_640_111 }));

    expect(chatEvents).toEqual([{ type: 'message.part.updated', part, time: 1_772_214_640_111 }]);

    transport.destroy();
  });

  it('delivers entity upserts with an event ID below the high-water mark', async () => {
    const { transport, serviceEvents, chatEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();

    const serviceCountBefore = serviceEvents.length;
    const chatCountBefore = chatEvents.length;

    // A later append-only event advances the cursor past an earlier tool part
    // row; the DO still rebroadcasts that older id when the part completes.
    sendRaw(eventWithId(10));
    sendRaw({
      eventId: 5,
      executionId: null,
      sessionId: 'ses-1',
      streamEventType: 'kilocode',
      timestamp: new Date().toISOString(),
      data: {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'part-tool-1',
            sessionID: 'ses-1',
            messageID: 'msg-1',
            type: 'tool',
            callID: 'call-1',
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: 'pwd' },
              output: '/tmp',
              title: 'pwd',
              metadata: {},
              time: { start: 1, end: 2 },
            },
          },
        },
      },
    });

    expect(serviceEvents.length).toBe(serviceCountBefore + 1);
    const toolUpdates = chatEvents
      .slice(chatCountBefore)
      .filter(e => e.type === 'message.part.updated');
    expect(toolUpdates).toHaveLength(1);
    expect(toolUpdates[0]).toMatchObject({
      type: 'message.part.updated',
      part: {
        tool: 'bash',
        state: { status: 'completed', input: { command: 'pwd' } },
      },
    });

    transport.destroy();
  });

  it('delivers a higher positive event ID and advances the cursor', async () => {
    const { transport, serviceEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();

    const serviceCountBefore = serviceEvents.length;

    sendRaw(eventWithId(3));
    sendRaw(eventWithId(8));

    expect(serviceEvents.length).toBe(serviceCountBefore + 2);

    transport.destroy();
  });

  it('always delivers event ID zero (synthetic sentinel)', async () => {
    const { transport, serviceEvents } = createTransportWithSinks();

    transport.connect();
    await flushPromises();

    const serviceCountBefore = serviceEvents.length;

    sendRaw(eventWithId(0));
    sendRaw(eventWithId(0));
    sendRaw(eventWithId(0));

    expect(serviceEvents.length).toBe(serviceCountBefore + 3);

    transport.destroy();
  });

  it('delivers overlapping reconnect frames without filtering by event ID', async () => {
    jest.useFakeTimers();
    try {
      async function flushMicrotasks(): Promise<void> {
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
        }
      }

      // Create events with observable unique IDs embedded in the status payload.
      // The retry status type carries an `attempt` field we use as a tag.
      function eventWithObservedId(eventId: number): CloudAgentEvent {
        return {
          eventId,
          executionId: null,
          sessionId: 'ses-1',
          streamEventType: 'kilocode',
          timestamp: new Date().toISOString(),
          data: {
            type: 'session.status',
            properties: {
              sessionID: 'ses-1',
              status: {
                type: 'retry',
                attempt: eventId,
                message: `exactly-once-${eventId}`,
                next: eventId + 1,
              },
            },
          },
        };
      }

      const { transport, serviceEvents } = createTransportWithSinks();

      transport.connect();
      await flushMicrotasks();

      sendRaw(createEvent('connected', {}));
      for (let id = 1; id <= 5; id++) {
        sendRaw(eventWithObservedId(id));
      }

      mockWs.onclose?.({
        code: 1006,
        reason: '',
        wasClean: false,
      } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();

      // Phase 2: DO exclusive fromId should start after the cursor, but if
      // overlapping frames arrive the client must still deliver them — entity
      // upserts can reuse older ids with newer payloads.
      const newMockWs = webSocketConstructor.mock.results.at(-1)?.value as MockWebSocket;
      newMockWs.onopen?.(new Event('open'));
      newMockWs.onmessage?.({ data: JSON.stringify(createEvent('connected', {})) } as MessageEvent);
      for (let id = 3; id <= 8; id++) {
        newMockWs.onmessage?.({
          data: JSON.stringify(eventWithObservedId(id)),
        } as MessageEvent);
      }
      await flushMicrotasks();

      const deliveredIds = serviceEvents
        .filter(
          (
            e
          ): e is Extract<ServiceEvent, { type: 'session.status' }> & {
            status: Extract<SessionStatus, { type: 'retry' }>;
          } => {
            if (e.type !== 'session.status') return false;
            return e.status.type === 'retry';
          }
        )
        .map(e => e.status.attempt)
        .sort((a, b) => a - b);

      expect(deliveredIds).toEqual([1, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8]);

      transport.destroy();
      newMockWs.onclose?.({
        code: 1000,
        reason: '',
        wasClean: true,
      } as CloseEvent);
    } finally {
      jest.useRealTimers();
    }
  });

  it('cursor never moves backward after delivering a higher ID', async () => {
    jest.useFakeTimers();
    try {
      async function flushMicrotasks(): Promise<void> {
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
        }
      }

      const { transport, serviceEvents } = createTransportWithSinks();

      transport.connect();
      await flushMicrotasks();

      const serviceCountBefore = serviceEvents.length;

      sendRaw(eventWithId(10));
      expect(serviceEvents.length).toBe(serviceCountBefore + 1);

      // Older id is still delivered (entity upsert), but cursor stays at 10.
      sendRaw(eventWithId(5));
      expect(serviceEvents.length).toBe(serviceCountBefore + 2);

      mockWs.onclose?.({
        code: 1006,
        reason: '',
        wasClean: false,
      } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();

      const reconnectUrl = String(webSocketConstructor.mock.calls.at(-1)?.[0]);
      expect(reconnectUrl).toContain('fromId=10');

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('passes through sentinel (ID 0) events without affecting the cursor for replay URLs', async () => {
    jest.useFakeTimers();
    try {
      async function flushMicrotasks(): Promise<void> {
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
        }
      }

      const { transport, serviceEvents } = createTransportWithSinks();

      transport.connect();
      await flushMicrotasks();

      const serviceCountBefore = serviceEvents.length;

      sendRaw(eventWithId(7));
      expect(serviceEvents.length).toBe(serviceCountBefore + 1);

      sendRaw(eventWithId(0));
      sendRaw(eventWithId(0));
      expect(serviceEvents.length).toBe(serviceCountBefore + 3);

      mockWs.onclose?.({
        code: 1006,
        reason: '',
        wasClean: false,
      } as CloseEvent);
      jest.advanceTimersByTime(2000);
      await flushMicrotasks();

      const reconnectUrl = String(webSocketConstructor.mock.calls.at(-1)?.[0]);
      expect(reconnectUrl).toContain('fromId=7');

      transport.destroy();
    } finally {
      jest.useRealTimers();
    }
  });
});

// Duplicate WebSocket connect investigation (W10.2)

describe('CloudAgentTransport single-connect guarantee', () => {
  it('opens exactly one connection per connect() call (no duplicate)', async () => {
    const getTicket = jest.fn(() => 'test-ticket');
    const fetchSnapshotPage = jest.fn().mockResolvedValue({
      kind: 'success' as const,
      info: { id: 'ses-1' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    });

    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket,
      fetchSnapshot: () => Promise.reject(new Error('legacy fetchSnapshot should not be called')),
      fetchSnapshotPage,
      websocketBaseUrl: 'ws://localhost:9999',
    });

    const transport = factory({
      onChatEvent: () => {},
      onServiceEvent: () => {},
    });

    transport.connect();
    await flushPromises();

    // One connect() must produce exactly one createConnection call. Each
    // createConnection maps 1:1 to a WebSocket construction (the transport
    // calls connect() once per createConnection, and connectInternal opens
    // exactly one socket), so the WebSocket constructor count is the direct
    // observable of createConnection calls. A duplicate driven from inside the
    // transport would show up here as a second construction.
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    expect(getTicket).toHaveBeenCalledTimes(1);

    transport.destroy();
  });

  it('opens exactly one connection when the ticket is expiring (refresh does not double-connect)', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const getTicket = jest
      .fn()
      .mockResolvedValueOnce({ ticket: 'expiring-ticket', expiresAt: nowSeconds + 5 })
      .mockResolvedValueOnce({ ticket: 'fresh-ticket', expiresAt: nowSeconds + 60 });
    const fetchSnapshotPage = jest.fn().mockResolvedValue({
      kind: 'success' as const,
      info: { id: 'ses-1' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
    });

    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId('ses-1'),
      kiloSessionId: kiloId('ses-1'),
      api: createMockApi(),
      getTicket,
      fetchSnapshot: () => Promise.reject(new Error('legacy fetchSnapshot should not be called')),
      fetchSnapshotPage,
      websocketBaseUrl: 'ws://localhost:9999',
    });

    const transport = factory({
      onChatEvent: () => {},
      onServiceEvent: () => {},
    });

    transport.connect();
    await flushPromises();
    await Promise.resolve();
    await Promise.resolve();

    // The pre-connect ticket refresh is a legitimate trigger: it refreshes the
    // ticket (second getTicket) but still opens exactly one WebSocket.
    expect(webSocketConstructor).toHaveBeenCalledTimes(1);
    expect(getTicket).toHaveBeenCalledTimes(2);
    expect(webSocketConstructor.mock.calls[0]?.[0]).toContain('ticket=fresh-ticket');

    transport.destroy();
  });
});

describe('CloudAgentTransport replay gap', () => {
  const sessionId = 'workspace_gap';

  function gapPage(updateCursor: number): unknown {
    return {
      kind: 'success',
      info: { id: 'ses_gap' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
      updateCursor,
      totalCostMicrodollars: 0,
    };
  }

  function createGapTransport(fetchCloudSnapshotPage: jest.Mock) {
    const reconciled: { page: SessionSnapshotPage; version?: ChatEventVersion }[] = [];
    const serviceEvents: ServiceEvent[] = [];
    const replayStarted = jest.fn();
    const factory = createCloudAgentTransport({
      sessionId: cloudAgentId(sessionId),
      kiloSessionId: kiloId('ses_gap'),
      api: createMockApi(),
      getTicket: () => 'ticket',
      websocketBaseUrl: 'ws://localhost:9999',
      fetchCloudSnapshotPage,
    });
    const transport = factory({
      onChatEvent() {},
      onServiceEvent: event => serviceEvents.push(event),
      onSnapshotReconcile: (page, version) => reconciled.push({ page, version }),
      onReplayStarted: replayStarted,
    });
    return { transport, reconciled, serviceEvents, replayStarted };
  }

  function connectedFrame(data: Record<string, unknown>, cursor: number): CloudAgentEvent {
    return {
      eventId: 0,
      cursor,
      executionId: 'exec-1',
      sessionId,
      streamEventType: 'connected',
      timestamp: new Date().toISOString(),
      data,
    };
  }

  it('reconciles a gap page without replaying it as a connect', async () => {
    const fetchPage = jest
      .fn()
      .mockResolvedValueOnce(gapPage(5))
      .mockResolvedValueOnce(gapPage(9));
    const { transport, reconciled, serviceEvents, replayStarted } =
      createGapTransport(fetchPage);
    try {
      transport.connect();
      await flushPromises();

      sendRaw(connectedFrame({ replayGap: true }, 10));
      await flushPromises();

      expect(reconciled).toEqual([
        {
          page: expect.objectContaining({ updateCursor: 9 }),
          version: { sourceId: sessionId, cursor: 9 },
        },
      ]);
      // The initial bounded read is the only connect this transport replayed;
      // the repair reconciled rows without starting another replay.
      expect(serviceEvents.filter(event => event.type === 'session.created')).toHaveLength(1);
      expect(replayStarted).toHaveBeenCalledOnce();
    } finally {
      transport.destroy();
    }
  });

  it('completes a pending gap repair after a reconnect whose connected has no gap', async () => {
    jest.useFakeTimers();
    const repair = deferred<unknown>();
    const fetchPage = jest
      .fn()
      .mockResolvedValueOnce(gapPage(5))
      .mockImplementationOnce(() => repair.promise);
    const { transport, reconciled } = createGapTransport(fetchPage);
    const flushMicrotasks = async () => {
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
    };
    try {
      transport.connect();
      await flushMicrotasks();
      mockWs.onopen?.(new Event('open'));
      sendRaw(connectedFrame({ replayGap: true }, 10));
      await flushMicrotasks();
      // The repair read is still pending when the socket drops.
      expect(fetchPage).toHaveBeenCalledTimes(2);

      mockWs.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      jest.advanceTimersByTime(2_000);
      await flushMicrotasks();
      mockWs.onopen?.(new Event('open'));
      // The cursor advanced past the pruned range, so the server reports no gap.
      sendRaw(connectedFrame({}, 12));
      await flushMicrotasks();

      repair.resolve(gapPage(9));
      await flushMicrotasks();
      expect(reconciled).toHaveLength(1);
      expect(reconciled[0]?.version).toEqual({ sourceId: sessionId, cursor: 9 });
    } finally {
      transport.destroy();
      jest.useRealTimers();
    }
  });
});
