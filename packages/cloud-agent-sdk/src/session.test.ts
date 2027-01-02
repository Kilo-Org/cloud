/**
 * Integration test for the full event pipeline: normalize → chat-processor + service-state.
 *
 * Instead of testing through createCloudAgentSession (which requires a WebSocket),
 * we wire the same components directly — mirroring session.ts's event routing logic.
 */
import { createTestSession, deferred, kiloId, stubTextPart, stubUserMessage } from './test-helpers';
import { createCloudAgentSession } from './session';
import type { RemoteModelState } from './remote-model-catalog';
import type { KiloSessionId, SessionSnapshotPageOutcome } from './types';
import { createMemoryStorage } from './storage/memory';
import type { SessionStorage } from './storage/types';
import {
  UserWebCommandError,
  type UserWebCliEvent,
  type UserWebSystemEvent,
} from './user-web-connection';
import {
  createEventHelpers,
  sessionInfo,
  userMsg,
  assistantMsg,
  textPart,
} from './__fixtures__/helpers';

describe('session pipeline integration', () => {
  const { createEvent, kilocode, resetCounter } = createEventHelpers();

  beforeEach(() => {
    resetCounter();
  });

  describe('full streaming lifecycle', () => {
    it('user message → assistant streaming → complete', () => {
      const { storage, serviceState, feedEvent } = createTestSession();

      feedEvent(kilocode('session.created', { info: sessionInfo('ses-1') }));

      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      expect(serviceState.getActivity()).toEqual({ type: 'busy' });

      feedEvent(kilocode('message.updated', { info: userMsg('msg-1') }));
      expect(storage.getMessageIds()).toEqual(['msg-1']);

      feedEvent(kilocode('message.part.updated', { part: textPart('p-1', 'msg-1', 'hello') }));
      expect(storage.getParts('msg-1')).toHaveLength(1);

      feedEvent(kilocode('message.updated', { info: assistantMsg('msg-2', 'msg-1') }));
      expect(storage.getMessageIds()).toEqual(['msg-1', 'msg-2']);

      feedEvent(kilocode('message.part.updated', { part: textPart('p-2', 'msg-2', 'Hi') }));
      feedEvent(kilocode('message.part.updated', { part: textPart('p-2', 'msg-2', 'Hi there') }));

      const parts = storage.getParts('msg-2');
      expect(parts).toHaveLength(1);
      expect(parts[0]).toEqual(expect.objectContaining({ text: 'Hi there' }));

      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'idle' } }));
      expect(serviceState.getActivity()).toEqual({ type: 'idle' });

      feedEvent(createEvent('complete', { currentBranch: 'main' }));
      expect(serviceState.getActivity()).toEqual({ type: 'idle' });
    });
  });

  describe('streaming text deltas', () => {
    it('accumulates text from message.part.delta events', () => {
      const { storage, feedEvent } = createTestSession();

      feedEvent(kilocode('session.created', { info: sessionInfo('ses-1') }));
      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      feedEvent(kilocode('message.updated', { info: assistantMsg('msg-1', 'p') }));

      // Streaming deltas (matching real traffic — message.part.delta events)
      feedEvent(
        kilocode('message.part.delta', {
          sessionID: 'ses-1',
          messageID: 'msg-1',
          partID: 'p-1',
          field: 'text',
          delta: 'Hello',
        })
      );
      feedEvent(
        kilocode('message.part.delta', {
          sessionID: 'ses-1',
          messageID: 'msg-1',
          partID: 'p-1',
          field: 'text',
          delta: ' world',
        })
      );

      const parts = storage.getParts('msg-1');
      expect(parts).toHaveLength(1);
      expect(parts[0]).toEqual(expect.objectContaining({ text: 'Hello world' }));

      feedEvent(
        kilocode('message.part.updated', {
          part: textPart('p-1', 'msg-1', 'Hello world!'),
        })
      );

      const finalParts = storage.getParts('msg-1');
      expect(finalParts).toHaveLength(1);
      expect(finalParts[0]).toEqual(expect.objectContaining({ text: 'Hello world!' }));
    });
  });

  describe('child sessions', () => {
    it('stores child session messages alongside root messages', () => {
      const { storage, feedEvent } = createTestSession();

      feedEvent(kilocode('session.created', { info: sessionInfo('ses-1') }));
      feedEvent(
        kilocode('session.created', {
          info: sessionInfo('child-1', { parentID: 'ses-1' }),
        })
      );

      feedEvent(kilocode('message.updated', { info: userMsg('msg-1', 'ses-1') }));

      feedEvent(
        kilocode('message.updated', {
          info: assistantMsg('msg-2', 'msg-1', 'child-1'),
        })
      );

      expect(storage.getMessageIds()).toEqual(['msg-1', 'msg-2']);
    });

    it('child session busy does not change activity', () => {
      const { serviceState, feedEvent } = createTestSession();

      feedEvent(kilocode('session.created', { info: sessionInfo('ses-1') }));
      feedEvent(
        kilocode('session.created', {
          info: sessionInfo('child-1', { parentID: 'ses-1' }),
        })
      );

      feedEvent(kilocode('session.status', { sessionID: 'child-1', status: { type: 'busy' } }));
      // Activity stays at initial connecting state (child busy doesn't promote to busy)
      expect(serviceState.getActivity()).toEqual({ type: 'connecting' });
    });
  });

  describe('activity transitions', () => {
    it('interrupted stops activity', () => {
      const { serviceState, feedEvent } = createTestSession();

      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      expect(serviceState.getActivity()).toEqual({ type: 'busy' });

      feedEvent(createEvent('interrupted', {}));
      expect(serviceState.getActivity()).toEqual({ type: 'idle' });
      expect(serviceState.getStatus()).toEqual({ type: 'interrupted' });
    });

    it('fatal error stops activity', () => {
      const { serviceState, feedEvent } = createTestSession();

      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      feedEvent(createEvent('error', { fatal: true }));
      expect(serviceState.getActivity()).toEqual({ type: 'idle' });
      expect(serviceState.getStatus()).toEqual({
        type: 'error',
        message: 'Session terminated',
        code: 'session-terminated',
      });
    });

    it('non-fatal error (warning) does not stop activity', () => {
      const { serviceState, feedEvent } = createTestSession();

      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      feedEvent(createEvent('error', { fatal: false }));
      expect(serviceState.getActivity()).toEqual({ type: 'busy' });
    });

    it('complete after idle keeps activity idle', () => {
      const { serviceState, feedEvent } = createTestSession();

      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'idle' } }));
      expect(serviceState.getActivity()).toEqual({ type: 'idle' });

      // Complete is redundant but harmless
      feedEvent(createEvent('complete', {}));
      expect(serviceState.getActivity()).toEqual({ type: 'idle' });
    });

    it('wrapper_disconnected stops activity', () => {
      const { serviceState, feedEvent } = createTestSession();

      feedEvent(kilocode('session.status', { sessionID: 'ses-1', status: { type: 'busy' } }));
      feedEvent(createEvent('wrapper_disconnected', {}));
      expect(serviceState.getActivity()).toEqual({ type: 'idle' });
      expect(serviceState.getStatus()).toEqual({ type: 'disconnected' });
    });
  });

  describe('immutable commit facts', () => {
    const completion = {
      messageId: 'assistant-1',
      userMessageId: 'user-1',
      success: true,
      commitHash: 'a'.repeat(40),
      commitMessage: 'fix: actual message\n\nFull body',
      committedAt: '2026-09-01T10:00:00.000Z',
      pushStatus: 'failed',
      commitMessageTruncated: true,
    };

    it.each([true, false])(
      'retains the local commit on failed push with operation success %s',
      success => {
        const { storage, serviceState, feedEvent } = createTestSession();
        const event = createEvent('autocommit_completed', { ...completion, success });
        feedEvent(event);
        expect(serviceState.getCommits()).toEqual([
          {
            commitHash: completion.commitHash,
            commitMessage: completion.commitMessage,
            messageId: completion.messageId,
            userMessageId: completion.userMessageId,
            committedAt: completion.committedAt,
            pushStatus: 'failed',
            commitMessageTruncated: true,
            timestamp: event.timestamp,
          },
        ]);
        expect(storage.getMessageIds()).toEqual([]);
      }
    );

    it('deduplicates live and materialized replay by full SHA and preserves the first metadata', () => {
      const { serviceState, feedEvent } = createTestSession();
      feedEvent(createEvent('autocommit_completed', completion));
      const original = serviceState.getCommits()[0];
      const replay = kilocode('autocommit_completed', {
        ...completion,
        commitMessage: 'duplicate',
      });
      feedEvent({ ...replay, eventId: 0 });
      feedEvent(createEvent('connected', {}));
      feedEvent({ ...replay, eventId: 0 });
      feedEvent({
        ...kilocode('autocommit_completed', {
          ...completion,
          commitHash: 'b'.repeat(40),
          committedAt: '2026-09-01T09:00:00.000Z',
        }),
        eventId: 0,
      });
      expect(serviceState.getCommits()).toHaveLength(2);
      expect(serviceState.getCommits()[0]).toBe(original);
    });

    it.each([
      { success: false, commitHash: undefined },
      { skipped: true },
      { commitHash: 'abc1234' },
      { commitHash: 'not-a-sha' },
    ])('does not promote skipped or unproven completions: %j', override => {
      const { serviceState, feedEvent } = createTestSession();
      feedEvent(createEvent('autocommit_completed', { ...completion, ...override }));
      expect(serviceState.getCommits()).toEqual([]);
    });

    it('clears the local collection without resurrecting it on replay; reset permits a fresh load', () => {
      const { serviceState, feedEvent } = createTestSession();
      const event = createEvent('autocommit_completed', completion);
      feedEvent(event);
      serviceState.clearCommits();
      feedEvent({ ...event, eventId: 0 });
      expect(serviceState.getCommits()).toEqual([]);
      serviceState.reset();
      expect(serviceState.snapshot().commits).toEqual([]);
      feedEvent(event);
      expect(serviceState.getCommits()).toHaveLength(1);
    });
  });

  describe('autocommit lifecycle', () => {
    it('tracks autocommit started and completed', () => {
      const { serviceState, feedEvent } = createTestSession();

      feedEvent(
        kilocode('message.updated', {
          info: assistantMsg('msg-1', 'p', 'ses-1', { time: { created: 1, completed: 2 } }),
        })
      );

      feedEvent(
        createEvent('autocommit_started', { messageId: 'msg-1', message: 'Committing...' })
      );
      expect(serviceState.getStatus()).toEqual({
        type: 'autocommit',
        step: 'started',
        message: 'Committing...',
      });

      feedEvent(
        createEvent('autocommit_completed', {
          messageId: 'msg-1',
          success: true,
          commitHash: 'a'.repeat(40),
          commitMessage: 'fix: bug',
        })
      );
      expect(serviceState.getStatus()).toEqual({
        type: 'autocommit',
        step: 'completed',
        message: `${'a'.repeat(7)} · fix: bug`,
      });
    });

    it('skipped autocommit does not change status', () => {
      const { serviceState, feedEvent } = createTestSession();

      const statusBefore = serviceState.getStatus();
      feedEvent(
        createEvent('autocommit_completed', {
          messageId: 'msg-1',
          success: true,
          skipped: true,
        })
      );
      expect(serviceState.getStatus()).toEqual(statusBefore);
    });

    it('failed autocommit sets status to failed', () => {
      const { serviceState, feedEvent } = createTestSession();

      feedEvent(
        kilocode('message.updated', {
          info: assistantMsg('msg-1', 'p'),
        })
      );

      feedEvent(createEvent('autocommit_started', { messageId: 'msg-1' }));
      feedEvent(
        createEvent('autocommit_completed', {
          messageId: 'msg-1',
          success: false,
          message: 'Merge conflict',
        })
      );

      expect(serviceState.getStatus()).toEqual({
        type: 'autocommit',
        step: 'failed',
        message: 'Merge conflict',
      });
    });
  });

  describe('part removal', () => {
    it('message.part.removed deletes the part', () => {
      const { storage, feedEvent } = createTestSession();

      feedEvent(kilocode('message.part.updated', { part: textPart('p-1', 'msg-1', 'hello') }));
      expect(storage.getParts('msg-1')).toHaveLength(1);

      feedEvent(
        kilocode('message.part.removed', {
          sessionID: 'ses-1',
          messageID: 'msg-1',
          partID: 'p-1',
        })
      );
      expect(storage.getParts('msg-1')).toHaveLength(0);
    });

    it('removing a nonexistent part is a no-op', () => {
      const { storage, feedEvent } = createTestSession();

      feedEvent(kilocode('message.part.updated', { part: textPart('p-1', 'msg-1', 'hello') }));

      feedEvent(
        kilocode('message.part.removed', {
          sessionID: 'ses-1',
          messageID: 'msg-1',
          partID: 'p-nonexistent',
        })
      );
      expect(storage.getParts('msg-1')).toHaveLength(1);
    });
  });

  describe('part upsert', () => {
    it('repeated updates replace previous part', () => {
      const { storage, feedEvent } = createTestSession();

      feedEvent(kilocode('message.part.updated', { part: textPart('p-1', 'msg-1', 'first') }));
      feedEvent(kilocode('message.part.updated', { part: textPart('p-1', 'msg-1', 'second') }));

      const parts = storage.getParts('msg-1');
      expect(parts).toHaveLength(1);
      expect(parts[0]).toEqual(expect.objectContaining({ text: 'second' }));
    });
  });

  describe('message ordering', () => {
    it('messages are sorted by ID', () => {
      const { storage, feedEvent } = createTestSession();

      feedEvent(kilocode('message.updated', { info: userMsg('msg-3') }));
      feedEvent(kilocode('message.updated', { info: userMsg('msg-1') }));
      feedEvent(kilocode('message.updated', { info: userMsg('msg-2') }));

      expect(storage.getMessageIds()).toEqual(['msg-1', 'msg-2', 'msg-3']);
    });

    it('duplicate message upsert does not duplicate ID', () => {
      const { storage, feedEvent } = createTestSession();

      feedEvent(kilocode('message.updated', { info: userMsg('msg-1') }));
      feedEvent(kilocode('message.updated', { info: userMsg('msg-1') }));

      expect(storage.getMessageIds()).toEqual(['msg-1']);
    });
  });

  describe('unknown events', () => {
    it('unrecognized event types are silently ignored', () => {
      const { storage, feedEvent } = createTestSession();

      feedEvent(createEvent('some_future_event', { foo: 'bar' }));
      expect(storage.getMessageIds()).toEqual([]);
    });
  });
});

describe('remote session transport state', () => {
  function createRemoteCliSession(storage: SessionStorage) {
    const root = kiloId('ses-remote-parent');
    const child = kiloId(`ses_${'2'.repeat(26)}`);
    const held = deferred<SessionSnapshotPageOutcome>();
    const fetchSnapshotPage = jest.fn(async (sessionId: KiloSessionId) =>
      sessionId === child
        ? await held.promise
        : {
            kind: 'success' as const,
            info: { id: sessionId },
            messages: [],
            nextCursor: null,
            omittedItemCount: 0,
          }
    );
    const cliListeners: Array<(event: UserWebCliEvent) => void> = [];
    const userWebConnection = {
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
      sendCommand: jest.fn(() =>
        Promise.resolve({
          all: [],
          default: {},
          connected: [],
          failed: [],
          protocolVersion: 1,
          truncated: false,
        })
      ),
      sendCommandToConnection: jest.fn(),
      onCliEvent: jest.fn((_sessionId: string, listener: (event: UserWebCliEvent) => void) => {
        cliListeners.push(listener);
        return jest.fn();
      }),
      onSystemEvent: jest.fn((_listener: (event: UserWebSystemEvent) => void) => jest.fn()),
      onReconnect: jest.fn((_listener: () => void) => jest.fn()),
      onSessionEvent: jest.fn(() => jest.fn()),
    };
    const emitCli = (event: UserWebCliEvent) => {
      for (const listener of cliListeners) listener(event);
    };
    const session = createCloudAgentSession({
      kiloSessionId: root,
      resolveSession: () => Promise.resolve({ type: 'remote', kiloSessionId: root }),
      transport: { userWebConnection, fetchSnapshotPage },
      storage,
    });
    return { root, child, held, emitCli, session };
  }

  it('publishes owner-scoped model state and dynamic send capability', async () => {
    let systemListener: ((event: UserWebSystemEvent) => void) | undefined;
    const onRemoteModelStateChange = jest.fn<void, [RemoteModelState]>();
    const onComposerCapabilityChange = jest.fn();
    const userWebConnection = {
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
      sendCommand: jest.fn(() =>
        Promise.resolve({
          all: [],
          default: {},
          connected: [],
          failed: [],
          protocolVersion: 1,
          truncated: false,
        })
      ),
      sendCommandToConnection: jest.fn(),
      onCliEvent: jest.fn(() => jest.fn()),
      onSystemEvent: jest.fn((listener: (event: UserWebSystemEvent) => void) => {
        systemListener = listener;
        return jest.fn();
      }),
      onReconnect: jest.fn(() => jest.fn()),
      onSessionEvent: jest.fn(() => jest.fn()),
    };
    const kiloSessionId = kiloId('ses-remote');
    const session = createCloudAgentSession({
      kiloSessionId,
      resolveSession: () => Promise.resolve({ type: 'remote', kiloSessionId }),
      transport: { userWebConnection },
      onRemoteModelStateChange,
      onComposerCapabilityChange,
    });

    session.connect();
    await Promise.resolve();
    expect(session.canSend).toBe(false);

    systemListener?.({
      event: 'sessions.list',
      data: {
        sessions: [
          {
            id: kiloSessionId,
            status: 'active',
            title: 'Remote',
            connectionId: 'owner',
          },
        ],
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(session.canSend).toBe(true);
    expect(onComposerCapabilityChange).toHaveBeenCalled();
    // An empty catalog is not a successful load: the transport self-heals it
    // (error refresh) instead of publishing an empty `idle` catalog.
    expect(onRemoteModelStateChange).toHaveBeenLastCalledWith({
      ownerConnectionId: 'owner',
      protocol: 'v1',
      refresh: 'error',
      error: 'Remote model catalog is empty',
    });
    session.destroy();
  });

  it('checks child delta baselines through storage.hasPart without reading parts', async () => {
    jest.useFakeTimers();
    try {
      const base = createMemoryStorage();
      const hasPart = jest.fn((messageId: string, partId: string) =>
        base.hasPart ? base.hasPart(messageId, partId) : false
      );
      const getPart = jest.fn((messageId: string, partId: string) =>
        base.getPart(messageId, partId)
      );
      const { root, child, held, emitCli, session } = createRemoteCliSession({
        ...base,
        hasPart,
        getPart,
      });
      const info = stubUserMessage({ id: 'message', sessionID: child });
      const part = stubTextPart({
        id: 'part',
        messageID: info.id,
        sessionID: child,
        text: 'A',
      });
      base.upsertMessage(info);
      base.upsertPart(info.id, part);

      session.connect();
      await jest.advanceTimersByTimeAsync(0);
      emitCli({
        sessionId: child,
        parentSessionId: root,
        event: 'session.transcript.invalidate',
        data: null,
      });
      await jest.advanceTimersByTimeAsync(5000);
      hasPart.mockClear();
      getPart.mockClear();

      emitCli({
        sessionId: child,
        parentSessionId: root,
        event: 'message.part.delta',
        data: {
          sessionID: child,
          messageID: info.id,
          partID: part.id,
          field: 'text',
          delta: 'B',
        },
      });

      expect(hasPart).toHaveBeenCalledWith(info.id, part.id);
      expect(getPart).not.toHaveBeenCalled();
      expect(base.getPart(info.id, part.id)).toMatchObject({ text: 'AB' });

      held.resolve({
        kind: 'success',
        info: { id: child },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      });
      await jest.advanceTimersByTimeAsync(0);
      session.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('defers child deltas when storage.hasPart reports no baseline', async () => {
    jest.useFakeTimers();
    try {
      const base = createMemoryStorage();
      const hasPart = jest.fn((messageId: string, partId: string) =>
        base.hasPart ? base.hasPart(messageId, partId) : false
      );
      const { root, child, held, emitCli, session } = createRemoteCliSession({
        ...base,
        hasPart,
      });

      session.connect();
      await jest.advanceTimersByTimeAsync(0);
      emitCli({
        sessionId: child,
        parentSessionId: root,
        event: 'session.transcript.invalidate',
        data: null,
      });
      await jest.advanceTimersByTimeAsync(5000);
      hasPart.mockClear();

      emitCli({
        sessionId: child,
        parentSessionId: root,
        event: 'message.part.delta',
        data: {
          sessionID: child,
          messageID: 'message',
          partID: 'part',
          field: 'text',
          delta: 'B',
        },
      });

      expect(hasPart).toHaveBeenCalledWith('message', 'part');
      expect(base.getPart('message', 'part')).toBeUndefined();

      held.resolve({
        kind: 'success',
        info: { id: child },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(base.getPart('message', 'part')).toMatchObject({ text: 'B' });
      session.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('falls back to getPart for child delta baselines when storage lacks hasPart', async () => {
    jest.useFakeTimers();
    try {
      const base = createMemoryStorage();
      const { hasPart: _hasPart, ...legacyStorage } = base;
      const getPart = jest.fn((messageId: string, partId: string) =>
        base.getPart(messageId, partId)
      );
      const { root, child, held, emitCli, session } = createRemoteCliSession({
        ...legacyStorage,
        getPart,
      });
      const info = stubUserMessage({ id: 'message', sessionID: child });
      const part = stubTextPart({
        id: 'part',
        messageID: info.id,
        sessionID: child,
        text: 'A',
      });
      base.upsertMessage(info);
      base.upsertPart(info.id, part);

      session.connect();
      await jest.advanceTimersByTimeAsync(0);
      emitCli({
        sessionId: child,
        parentSessionId: root,
        event: 'session.transcript.invalidate',
        data: null,
      });
      await jest.advanceTimersByTimeAsync(5000);
      getPart.mockClear();

      emitCli({
        sessionId: child,
        parentSessionId: root,
        event: 'message.part.delta',
        data: {
          sessionID: child,
          messageID: info.id,
          partID: part.id,
          field: 'text',
          delta: 'B',
        },
      });

      expect(getPart).toHaveBeenCalledWith(info.id, part.id);
      expect(base.getPart(info.id, part.id)).toMatchObject({ text: 'AB' });

      held.resolve({
        kind: 'success',
        info: { id: child },
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      });
      await jest.advanceTimersByTimeAsync(0);
      session.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reconciles events across the reported root session id and excludes child session ids', async () => {
    jest.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const route = kiloId('ses-route');
      const native = kiloId('ses-native');
      const child = kiloId('ses-child');
      const childMissingParent = kiloId('ses-child-no-parent');
      const cliListeners: Array<(event: UserWebCliEvent) => void> = [];
      const userWebConnection = {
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
        sendCommand: jest.fn(() =>
          Promise.resolve({
            all: [],
            default: {},
            connected: [],
            failed: [],
            protocolVersion: 1,
            truncated: false,
          })
        ),
        sendCommandToConnection: jest.fn(),
        onCliEvent: jest.fn((_sessionId: string, listener: (event: UserWebCliEvent) => void) => {
          cliListeners.push(listener);
          return jest.fn();
        }),
        onSystemEvent: jest.fn((_listener: (event: UserWebSystemEvent) => void) => jest.fn()),
        onReconnect: jest.fn((_listener: () => void) => jest.fn()),
        onSessionEvent: jest.fn(() => jest.fn()),
      };
      const emitCli = (event: UserWebCliEvent) => {
        for (const listener of cliListeners) listener(event);
      };
      const session = createCloudAgentSession({
        kiloSessionId: route,
        resolveSession: () => Promise.resolve({ type: 'remote', kiloSessionId: route }),
        transport: {
          userWebConnection,
          fetchSnapshotPage: jest.fn(async sessionId => ({
            kind: 'success' as const,
            info: { id: sessionId },
            messages: [],
            nextCursor: null,
            omittedItemCount: 0,
          })),
        },
        storage,
      });

      session.connect();
      await jest.advanceTimersByTimeAsync(0);
      emitCli({
        sessionId: route,
        event: 'session.created',
        data: { info: sessionInfo(native) },
      });
      emitCli({
        sessionId: child,
        parentSessionId: route,
        event: 'session.created',
        data: { info: sessionInfo(child, { parentID: native }) },
      });

      emitCli({
        sessionId: route,
        event: 'message.updated',
        data: { info: userMsg('msg-1', route) },
      });
      emitCli({
        sessionId: route,
        event: 'message.part.updated',
        data: { part: textPart('part-1', 'msg-1', 'first', route) },
      });
      emitCli({
        sessionId: route,
        event: 'message.updated',
        data: { info: userMsg('msg-1', native) },
      });
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe(native);

      emitCli({
        sessionId: route,
        event: 'message.updated',
        data: { info: userMsg('msg-1', route) },
      });
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe(native);

      emitCli({
        sessionId: child,
        parentSessionId: route,
        event: 'message.updated',
        data: { info: userMsg('msg-1', child) },
      });
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe(native);

      emitCli({
        sessionId: childMissingParent,
        parentSessionId: route,
        event: 'session.created',
        data: { info: sessionInfo(childMissingParent) },
      });
      emitCli({
        sessionId: childMissingParent,
        parentSessionId: route,
        event: 'message.updated',
        data: { info: userMsg('msg-1', childMissingParent) },
      });
      expect(storage.getMessageInfo('msg-1')?.sessionID).toBe(native);
      session.destroy();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('remote session create and retry commands', () => {
  const REMOTE_CREATED_SESSION_ID = 'ses_12345678901234567890123456';

  function createRemoteSessionFixture() {
    let systemListener: ((event: UserWebSystemEvent) => void) | undefined;
    const userWebConnection = {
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
      sendCommand: jest.fn<Promise<unknown>, [string, string, unknown, string?, string?]>(() =>
        Promise.resolve({
          all: [],
          default: {},
          connected: [],
          failed: [],
          protocolVersion: 1,
          truncated: false,
        })
      ),
      sendCommandToConnection: jest.fn(),
      onCliEvent: jest.fn(() => jest.fn()),
      onSystemEvent: jest.fn((listener: (event: UserWebSystemEvent) => void) => {
        systemListener = listener;
        return jest.fn();
      }),
      onReconnect: jest.fn(() => jest.fn()),
      onSessionEvent: jest.fn(() => jest.fn()),
    };
    const kiloSessionId = kiloId('ses-remote');
    const session = createCloudAgentSession({
      kiloSessionId,
      resolveSession: () => Promise.resolve({ type: 'remote', kiloSessionId }),
      transport: { userWebConnection },
    });

    return { userWebConnection, session, systemListener: () => systemListener };
  }

  function emitOwner(
    systemListener: ((event: UserWebSystemEvent) => void) | undefined,
    kiloSessionId: KiloSessionId
  ): void {
    systemListener?.({
      event: 'sessions.list',
      data: {
        sessions: [{ id: kiloSessionId, status: 'active', title: 'Remote', connectionId: 'owner' }],
      },
    });
  }

  it('createRemoteSession returns the KiloSessionId from the remote transport', async () => {
    const { userWebConnection, session, systemListener } = createRemoteSessionFixture();

    session.connect();
    await Promise.resolve();
    emitOwner(systemListener(), kiloId('ses-remote'));
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockResolvedValue({ protocolVersion: 1, sessionID: REMOTE_CREATED_SESSION_ID });

    const result = await session.createRemoteSession();
    expect(result).toBe(REMOTE_CREATED_SESSION_ID);
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      kiloId('ses-remote'),
      'create_session',
      { protocolVersion: 1 },
      'owner'
    );
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    session.destroy();
  });

  it('createRemoteSession forwards optional inheritance input to the transport', async () => {
    const { userWebConnection, session, systemListener } = createRemoteSessionFixture();

    session.connect();
    await Promise.resolve();
    emitOwner(systemListener(), kiloId('ses-remote'));
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockResolvedValue({ protocolVersion: 1, sessionID: REMOTE_CREATED_SESSION_ID });

    await session.createRemoteSession({
      agent: 'architect',
      model: { providerID: 'kilo', modelID: 'kilo-auto' },
      orgId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    });
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      kiloId('ses-remote'),
      'create_session',
      {
        protocolVersion: 1,
        agent: 'architect',
        model: { providerID: 'kilo', modelID: 'kilo-auto' },
        orgId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      },
      'owner'
    );
    session.destroy();
  });

  it('createRemoteSession propagates an actionable UserWebCommandError', async () => {
    const { userWebConnection, session, systemListener } = createRemoteSessionFixture();

    session.connect();
    await Promise.resolve();
    emitOwner(systemListener(), kiloId('ses-remote'));
    await Promise.resolve();
    await Promise.resolve();

    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest.mocked(userWebConnection.sendCommand).mockRejectedValue(
      new UserWebCommandError({
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Creating remote sessions from mobile requires a newer Kilo CLI.',
      })
    );

    await expect(session.createRemoteSession()).rejects.toEqual(
      expect.objectContaining({
        name: 'UserWebCommandError',
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'Creating remote sessions from mobile requires a newer Kilo CLI.',
      })
    );
    expect(userWebConnection.sendCommandToConnection).not.toHaveBeenCalled();
    session.destroy();
  });

  it('replays the stored create result when the caller retries the intent', async () => {
    const { userWebConnection, session, systemListener } = createRemoteSessionFixture();

    session.connect();
    await Promise.resolve();
    emitOwner(systemListener(), kiloId('ses-remote'));
    await Promise.resolve();
    await Promise.resolve();

    // Relay-shaped durable dedupe: one stored terminal result per mutation id,
    // and the first reply never reaches the client.
    const stored = new Map<string, unknown>();
    const provisioned: string[] = [];
    jest.mocked(userWebConnection.sendCommand).mockClear();
    jest
      .mocked(userWebConnection.sendCommand)
      .mockImplementation(async (_sessionId, command, _data, _owner, mutationId) => {
        if (command !== 'create_session') return { ok: true };
        const key = mutationId ?? '<none>';
        const existing = stored.get(key);
        if (existing !== undefined) return existing;
        const result = { protocolVersion: 1, sessionID: REMOTE_CREATED_SESSION_ID };
        stored.set(key, result);
        provisioned.push(key);
        throw new Error('Command timed out');
      });

    await expect(session.createRemoteSession({ mutationId: 'intent-7' })).rejects.toThrow(
      'Command timed out'
    );
    await expect(session.createRemoteSession({ mutationId: 'intent-7' })).resolves.toBe(
      REMOTE_CREATED_SESSION_ID
    );

    expect(provisioned).toEqual(['intent-7:ext']);
    session.destroy();
  });

  it('retryRemoteCommands delegates to the remote transport', async () => {
    const { userWebConnection, session, systemListener } = createRemoteSessionFixture();
    let commandRequest = 0;
    jest.mocked(userWebConnection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') {
        return Promise.resolve({
          all: [],
          default: {},
          connected: [],
          failed: [],
          protocolVersion: 1,
          truncated: false,
        });
      }
      commandRequest += 1;
      return commandRequest === 1
        ? Promise.resolve({ protocolVersion: 1, commands: [] })
        : Promise.resolve({ protocolVersion: 1, commands: [{ name: 'review', hints: [] }] });
    });

    session.connect();
    await Promise.resolve();
    emitOwner(systemListener(), kiloId('ses-remote'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const initialListCommands = jest
      .mocked(userWebConnection.sendCommand)
      .mock.calls.filter(([, command]) => command === 'list_commands').length;

    session.retryRemoteCommands();
    await Promise.resolve();
    await Promise.resolve();

    expect(
      jest
        .mocked(userWebConnection.sendCommand)
        .mock.calls.filter(([, command]) => command === 'list_commands')
    ).toHaveLength(initialListCommands + 1);
    session.destroy();
  });

  it('exitRemoteSession forwards through the remote transport', async () => {
    const { userWebConnection, session, systemListener } = createRemoteSessionFixture();
    jest.mocked(userWebConnection.sendCommand).mockImplementation((_sessionId, command) => {
      if (command === 'list_models') {
        return Promise.resolve({
          all: [],
          default: {},
          connected: [],
          failed: [],
          protocolVersion: 1,
          truncated: false,
        });
      }
      if (command === 'list_commands') {
        return Promise.resolve({
          protocolVersion: 1,
          canExitSession: true,
          commands: [],
        });
      }
      return Promise.resolve({});
    });

    session.connect();
    await Promise.resolve();
    emitOwner(systemListener(), kiloId('ses-remote'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.mocked(userWebConnection.sendCommand).mockClear();

    await expect(session.exitRemoteSession()).resolves.toBeUndefined();
    expect(userWebConnection.sendCommand).toHaveBeenCalledWith(
      kiloId('ses-remote'),
      'exit_cli',
      { protocolVersion: 1 },
      'owner'
    );
    session.destroy();
  });

  it.each(['cloud-agent', 'read-only'] as const)(
    'exitRemoteSession rejects with the stable unsupported error for %s sessions',
    async type => {
      const kiloSessionId = kiloId('ses-unsupported');
      const session = createCloudAgentSession({
        kiloSessionId,
        resolveSession: () =>
          Promise.resolve(
            type === 'cloud-agent'
              ? {
                  type,
                  kiloSessionId,
                  cloudAgentSessionId: 'agent-unsupported' as never,
                }
              : { type, kiloSessionId }
          ),
        websocketBaseUrl: 'ws://example.test',
        transport: {
          getTicket: () => 'ticket',
          api: {
            send: jest.fn(),
            interrupt: jest.fn(),
            answer: jest.fn(),
            reject: jest.fn(),
            respondToPermission: jest.fn(),
          },
          fetchSnapshot: () => Promise.resolve({ info: { id: kiloSessionId }, messages: [] }),
        },
      });

      session.connect();
      await Promise.resolve();
      await Promise.resolve();

      await expect(session.exitRemoteSession()).rejects.toMatchObject({
        message: 'Remote session exit is not supported for the current session',
      });
      session.destroy();
    }
  );
});
