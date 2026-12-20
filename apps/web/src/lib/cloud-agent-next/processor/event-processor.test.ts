import { createEventProcessor } from './event-processor';
import type { EventProcessorCallbacks, ProcessedMessage } from './types';
import type { CloudAgentEvent } from '../event-types';

function createEvent(
  streamEventType: string,
  data: unknown,
  sessionId = 'session-123'
): CloudAgentEvent {
  return {
    eventId: Date.now(),
    executionId: 'exec-123',
    sessionId,
    streamEventType,
    timestamp: new Date().toISOString(),
    data,
  };
}

function createKilocodeEvent(
  type: string,
  properties: unknown,
  sessionId = 'session-123'
): CloudAgentEvent {
  return createEvent('kilocode', { type, properties }, sessionId);
}

function createAssistantInfo(id: string, sessionId = 'session-123', completed?: number) {
  return {
    id,
    sessionID: sessionId,
    role: 'assistant' as const,
    time: { created: Date.now(), ...(completed ? { completed } : {}) },
    parentID: 'parent-msg',
    modelID: 'claude-3',
    providerID: 'anthropic',
    mode: 'code',
    agent: 'build',
    path: { cwd: '/test', root: '/test' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function createUserInfo(id: string, sessionId = 'session-123') {
  return {
    id,
    sessionID: sessionId,
    role: 'user' as const,
    time: { created: Date.now() },
    agent: 'build',
    model: { providerID: 'anthropic', modelID: 'claude-3' },
  };
}

describe('createEventProcessor', () => {
  describe('message.updated events', () => {
    it('should create a new message on first message.updated', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      const event = createKilocodeEvent('message.updated', {
        info: createAssistantInfo('msg-1'),
      });

      processor.processEvent(event);

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageUpdated).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        expect.objectContaining({
          info: expect.objectContaining({ id: 'msg-1' }),
          parts: [],
        }),
        null
      );
    });

    it('should update existing message info on subsequent message.updated', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(2);
      expect(callbacks.onMessageUpdated).toHaveBeenLastCalledWith(
        'session-123',
        'msg-1',
        expect.objectContaining({ info: expect.objectContaining({ role: 'assistant' }) }),
        null
      );
    });

    it('should fire onMessageCompleted and remove from buffer when assistant message completes', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1', 'session-123', Date.now()),
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        expect.objectContaining({ info: expect.objectContaining({ id: 'msg-1' }) }),
        null
      );
    });

    it('should keep assistant parts after a late post-completion message.updated', () => {
      let latestMessage: ProcessedMessage | undefined;
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn((_, __, message) => {
          latestMessage = {
            info: message.info,
            parts: [...message.parts],
          };
        }),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );
      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'part-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'text',
            text: 'Hello world',
          },
        })
      );
      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1', 'session-123', Date.now()),
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1', 'session-123', Date.now()),
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(latestMessage).toEqual(
        expect.objectContaining({
          parts: [expect.objectContaining({ id: 'part-1', text: 'Hello world' })],
        })
      );
    });

    it('should complete user messages when session goes idle', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createUserInfo('msg-1') })
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'idle' },
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        expect.objectContaining({ info: expect.objectContaining({ role: 'user' }) }),
        null
      );
    });

    it('should not re-complete the same user message on repeated idle signals', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createUserInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'idle' },
        })
      );
      processor.processEvent(createKilocodeEvent('session.idle', { sessionID: 'session-123' }));
      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'idle' },
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        expect.objectContaining({ info: expect.objectContaining({ role: 'user' }) }),
        null
      );
    });
  });

  describe('message.part.updated events', () => {
    it('should add a part to an existing message', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onPartUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'part-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'text',
            text: 'Hello',
          },
        })
      );

      expect(callbacks.onPartUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onPartUpdated).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        'part-1',
        expect.objectContaining({ id: 'part-1', text: 'Hello' }),
        null
      );
    });

    it('should queue parts that arrive before their message', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onPartUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'part-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'text',
            text: 'Hello',
          },
        })
      );

      expect(callbacks.onPartUpdated).not.toHaveBeenCalled();

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      expect(callbacks.onPartUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onPartUpdated).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        'part-1',
        expect.objectContaining({ id: 'part-1' }),
        null
      );
    });

    it('should complete message when assistant message has completed time', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onPartUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1', 'session-123'),
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'part-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'text',
            text: 'Hello',
            time: { start: Date.now() },
          },
        })
      );

      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1', 'session-123', Date.now()),
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        expect.objectContaining({ info: expect.objectContaining({ id: 'msg-1' }) }),
        null
      );
    });

    it('should merge late part updates into a completed assistant message', () => {
      let latestMessage: ProcessedMessage | undefined;
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn((_, __, message) => {
          latestMessage = message;
        }),
        onPartUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );
      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'part-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'text',
            text: 'Hello',
          },
        })
      );
      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1', 'session-123', Date.now()),
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'part-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'text',
            text: 'Hello world',
          },
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onPartUpdated).toHaveBeenLastCalledWith(
        'session-123',
        'msg-1',
        'part-1',
        expect.objectContaining({ text: 'Hello world' }),
        null
      );
      expect(latestMessage?.parts).toEqual([
        expect.objectContaining({ id: 'part-1', text: 'Hello world' }),
      ]);
    });
  });

  describe('message.part.removed events', () => {
    it('should remove a part from a message', () => {
      const callbacks: EventProcessorCallbacks = {
        onPartUpdated: jest.fn(),
        onPartRemoved: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'part-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'text',
            text: 'Hello',
          },
        })
      );

      expect(callbacks.onPartUpdated).toHaveBeenCalledTimes(1);

      processor.processEvent(
        createKilocodeEvent('message.part.removed', {
          sessionID: 'session-123',
          messageID: 'msg-1',
          partID: 'part-1',
        })
      );

      expect(callbacks.onPartRemoved).toHaveBeenCalledWith('session-123', 'msg-1', 'part-1', null);
    });
  });

  describe('session.status events', () => {
    it('should update session status to busy and set streaming true', () => {
      const callbacks: EventProcessorCallbacks = {
        onSessionStatusChanged: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      expect(callbacks.onSessionStatusChanged).toHaveBeenCalledWith({ type: 'busy' });
      expect(callbacks.onStreamingChanged).toHaveBeenCalledWith(true);
    });

    it('should update session status to idle without stopping streaming (complete event does that)', () => {
      const callbacks: EventProcessorCallbacks = {
        onSessionStatusChanged: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'idle' },
        })
      );

      expect(callbacks.onSessionStatusChanged).toHaveBeenLastCalledWith({ type: 'idle' });
      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamingChanged).toHaveBeenCalledWith(true);
    });

    it('should handle retry status without changing streaming state', () => {
      const callbacks: EventProcessorCallbacks = {
        onSessionStatusChanged: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'retry', attempt: 1, message: 'Rate limited', next: Date.now() + 5000 },
        })
      );

      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamingChanged).toHaveBeenCalledWith(true);
    });
  });

  describe('session.created events', () => {
    it('should track child sessions by parentID and route messages correctly', () => {
      const callbacks: EventProcessorCallbacks = {
        onSessionCreated: jest.fn(),
        onMessageUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.created', {
          info: {
            id: 'child-session-1',
            slug: 'child',
            projectID: 'proj-1',
            directory: '/test',
            parentID: 'session-123',
            title: 'Child Session',
            version: '1.0',
            time: { created: Date.now(), updated: Date.now() },
          },
        })
      );

      expect(callbacks.onSessionCreated).toHaveBeenCalled();

      processor.processEvent(
        createKilocodeEvent(
          'message.updated',
          {
            info: createAssistantInfo('child-msg-1', 'child-session-1'),
          },
          'child-session-1'
        )
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledWith(
        'child-session-1',
        'child-msg-1',
        expect.objectContaining({ info: expect.objectContaining({ id: 'child-msg-1' }) }),
        'session-123'
      );
    });

    it('should distinguish root and child session messages via parentSessionId callback arg', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.created', {
          info: {
            id: 'child-session-1',
            slug: 'child',
            projectID: 'proj-1',
            directory: '/test',
            parentID: 'session-123',
            title: 'Child Session',
            version: '1.0',
            time: { created: Date.now(), updated: Date.now() },
          },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('root-msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent(
          'message.updated',
          { info: createAssistantInfo('child-msg-1', 'child-session-1') },
          'child-session-1'
        )
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledWith(
        'session-123',
        'root-msg-1',
        expect.anything(),
        null
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledWith(
        'child-session-1',
        'child-msg-1',
        expect.anything(),
        'session-123'
      );
    });
  });

  describe('child session event filtering', () => {
    function registerChildSession(
      processor: ReturnType<typeof createEventProcessor>,
      childId: string,
      parentId: string
    ) {
      processor.processEvent(
        createKilocodeEvent('session.created', {
          info: {
            id: childId,
            slug: 'child',
            projectID: 'proj-1',
            directory: '/test',
            parentID: parentId,
            title: 'Child Session',
            version: '1.0',
            time: { created: Date.now(), updated: Date.now() },
          },
        })
      );
    }

    it('should not fire onSessionStatusChanged or onStreamingChanged for child session status events', () => {
      const callbacks: EventProcessorCallbacks = {
        onSessionStatusChanged: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      registerChildSession(processor, 'child-1', 'session-123');

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'child-1',
          status: { type: 'busy' },
        })
      );

      expect(callbacks.onSessionStatusChanged).not.toHaveBeenCalled();
      expect(callbacks.onStreamingChanged).not.toHaveBeenCalled();

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'child-1',
          status: { type: 'idle' },
        })
      );

      expect(callbacks.onSessionStatusChanged).not.toHaveBeenCalled();
      expect(callbacks.onStreamingChanged).not.toHaveBeenCalled();
    });

    it('should not toggle streaming when child session emits session.idle', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      registerChildSession(processor, 'child-1', 'session-123');

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      expect(callbacks.onStreamingChanged).toHaveBeenCalledWith(true);

      // Child session emits idle — should NOT set streaming false
      // (neither root nor child idle stops streaming; only `complete` does)
      processor.processEvent(createKilocodeEvent('session.idle', { sessionID: 'child-1' }));

      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);
    });

    it('should still complete user messages when child session goes idle', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      registerChildSession(processor, 'child-1', 'session-123');

      processor.processEvent(
        createKilocodeEvent(
          'message.updated',
          { info: createUserInfo('child-user-msg', 'child-1') },
          'child-1'
        )
      );

      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();

      processor.processEvent(createKilocodeEvent('session.idle', { sessionID: 'child-1' }));

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledWith(
        'child-1',
        'child-user-msg',
        expect.objectContaining({ info: expect.objectContaining({ role: 'user' }) }),
        'session-123'
      );
    });

    it('should not toggle streaming for child session error, but still fire onError', () => {
      const callbacks: EventProcessorCallbacks = {
        onError: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      registerChildSession(processor, 'child-1', 'session-123');

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      expect(callbacks.onStreamingChanged).toHaveBeenCalledWith(true);

      processor.processEvent(
        createKilocodeEvent('session.error', {
          sessionID: 'child-1',
          error: 'Child failed',
        })
      );

      expect(callbacks.onError).toHaveBeenCalledWith('Child failed', 'child-1');
      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);
    });

    it('should not toggle streaming for child session turn close error, but still complete messages', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      registerChildSession(processor, 'child-1', 'session-123');

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent(
          'message.updated',
          { info: createAssistantInfo('child-msg-1', 'child-1') },
          'child-1'
        )
      );

      processor.processEvent(
        createKilocodeEvent('session.turn.close', {
          sessionID: 'child-1',
          reason: 'error',
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      // No ErrorBanner — the session is still alive
      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);
    });
  });

  describe('session.error events', () => {
    it('should call onError callback and stop streaming', () => {
      const callbacks: EventProcessorCallbacks = {
        onError: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('session.error', {
          sessionID: 'session-123',
          error: 'Something went wrong',
        })
      );

      expect(callbacks.onError).toHaveBeenCalledWith('Something went wrong', 'session-123');
      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
    });
  });

  describe('message ordering via callbacks', () => {
    it('should emit messages in order they are received', () => {
      const messageIds: string[] = [];
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn((_, messageId) => {
          messageIds.push(messageId);
        }),
      };
      const processor = createEventProcessor({ callbacks });

      const now = Date.now();

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: { ...createAssistantInfo('msg-2'), time: { created: now + 1000 } },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: { ...createAssistantInfo('msg-1'), time: { created: now } },
        })
      );

      expect(messageIds).toEqual(['msg-2', 'msg-1']);
    });

    it('should not emit completed messages after completion', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-2', 'session-123', Date.now()),
        })
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(2);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledWith(
        'session-123',
        'msg-2',
        expect.anything(),
        null
      );
    });
  });

  describe('clear', () => {
    it('should allow processing new events after clear', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onSessionStatusChanged: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamingChanged).toHaveBeenCalledWith(true);

      processor.clear();

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-2') })
      );

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(2);
      expect(callbacks.onMessageUpdated).toHaveBeenLastCalledWith(
        'session-123',
        'msg-2',
        expect.anything(),
        null
      );
    });
  });

  describe('unwrapped events', () => {
    it('should handle events without kilocode wrapper', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      const event = createEvent('message.updated', {
        info: createUserInfo('msg-1'),
      });

      processor.processEvent(event);

      expect(callbacks.onMessageUpdated).toHaveBeenCalled();
    });
  });

  describe('session.turn.close events', () => {
    it('should force-complete in-flight assistant messages on error reason', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();

      processor.processEvent(
        createKilocodeEvent('session.turn.close', {
          sessionID: 'session-123',
          reason: 'error',
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        expect.objectContaining({
          info: expect.objectContaining({
            id: 'msg-1',
            time: expect.objectContaining({ completed: expect.any(Number) }),
          }),
        }),
        null
      );

      // No ErrorBanner — the session is still alive, user can retry
      expect(callbacks.onError).not.toHaveBeenCalled();
    });

    it('should not force-complete messages when reason is not error', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('session.turn.close', {
          sessionID: 'session-123',
          reason: 'complete',
        })
      );

      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();
      expect(callbacks.onError).not.toHaveBeenCalled();
    });

    it('should also complete pending user messages on error turn close', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createUserInfo('user-msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('assist-msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('session.turn.close', {
          sessionID: 'session-123',
          reason: 'error',
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(2);
    });
  });

  describe('forceCompleteAll', () => {
    it('should force-complete in-flight assistant messages', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();

      processor.forceCompleteAll();

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledWith(
        'session-123',
        'msg-1',
        expect.objectContaining({
          info: expect.objectContaining({
            id: 'msg-1',
            time: expect.objectContaining({ completed: expect.any(Number) }),
          }),
        }),
        null
      );

      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
    });

    it('should complete pending user messages', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createUserInfo('user-msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('assist-msg-1') })
      );

      processor.forceCompleteAll();

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(2);
    });

    it('should not fire onError', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.forceCompleteAll();

      // forceCompleteAll should NOT fire onError (unlike handleSessionTurnClose)
      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
    });

    it('should be a no-op when there are no in-flight messages', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.forceCompleteAll();

      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();
      expect(callbacks.onStreamingChanged).not.toHaveBeenCalled();
    });

    it('should ignore already-completed assistant messages', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );
      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1', 'session-123', Date.now()),
        })
      );

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);

      processor.forceCompleteAll();

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
    });

    it('should force-complete running tool parts to error state preserving time.start', () => {
      let completedMessage: ProcessedMessage | undefined;
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onPartUpdated: jest.fn(),
        onMessageCompleted: jest.fn((_, __, message) => {
          completedMessage = message;
        }),
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'tool-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'tool',
            callID: 'call-1',
            tool: 'some_tool',
            state: { status: 'running', input: { arg: 'value' }, time: { start: 1000 } },
          },
        })
      );

      processor.forceCompleteAll();

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      const toolPart = completedMessage?.parts.find(p => p.type === 'tool');
      if (!toolPart || toolPart.type !== 'tool') throw new Error('Expected tool part');
      expect(toolPart.state.status).toBe('error');
      if (toolPart.state.status !== 'error') throw new Error('Expected error status');
      expect(toolPart.state.error).toBe('Connection lost');
      expect(toolPart.state.time.start).toBe(1000);
    });

    it('should force-complete pending tool parts to error state', () => {
      let completedMessage: ProcessedMessage | undefined;
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onPartUpdated: jest.fn(),
        onMessageCompleted: jest.fn((_, __, message) => {
          completedMessage = message;
        }),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'tool-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'tool',
            callID: 'call-1',
            tool: 'some_tool',
            state: { status: 'pending', input: { x: 1 }, raw: '{}' },
          },
        })
      );

      processor.forceCompleteAll();

      const toolPart = completedMessage?.parts.find(p => p.type === 'tool');
      if (!toolPart || toolPart.type !== 'tool') throw new Error('Expected tool part');
      expect(toolPart.state.status).toBe('error');
      if (toolPart.state.status !== 'error') throw new Error('Expected error status');
      expect(toolPart.state.error).toBe('Connection lost');
    });

    it('should not modify already-completed or errored tool parts', () => {
      let completedMessage: ProcessedMessage | undefined;
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onPartUpdated: jest.fn(),
        onMessageCompleted: jest.fn((_, __, message) => {
          completedMessage = message;
        }),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'tool-done',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'tool',
            callID: 'call-done',
            tool: 'done_tool',
            state: {
              status: 'completed',
              input: {},
              output: 'ok',
              title: 'Done',
              metadata: {},
              time: { start: 500, end: 600 },
            },
          },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'tool-err',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'tool',
            callID: 'call-err',
            tool: 'err_tool',
            state: {
              status: 'error',
              input: {},
              error: 'original error',
              time: { start: 700, end: 800 },
            },
          },
        })
      );

      processor.forceCompleteAll();

      const completedPart = completedMessage?.parts.find(
        p => p.type === 'tool' && p.id === 'tool-done'
      );
      const erroredPart = completedMessage?.parts.find(
        p => p.type === 'tool' && p.id === 'tool-err'
      );

      if (!completedPart || completedPart.type !== 'tool') throw new Error('Expected tool part');
      expect(completedPart.state.status).toBe('completed');
      if (!erroredPart || erroredPart.type !== 'tool') throw new Error('Expected tool part');
      expect(erroredPart.state.status).toBe('error');
      if (erroredPart.state.status !== 'error') throw new Error('Expected error status');
      expect(erroredPart.state.error).toBe('original error');
    });

    it('should force-complete stuck tool parts on already-completed messages via onMessageUpdated', () => {
      let updatedMessage: ProcessedMessage | undefined;
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn((_, __, message) => {
          updatedMessage = message;
        }),
        onMessageCompleted: jest.fn(),
        onPartUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1', 'session-123', Date.now()),
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.part.updated', {
          part: {
            id: 'tool-1',
            sessionID: 'session-123',
            messageID: 'msg-1',
            type: 'tool',
            callID: 'call-1',
            tool: 'some_tool',
            state: { status: 'running', input: { arg: 'value' }, time: { start: 2000 } },
          },
        })
      );

      // onMessageCompleted already fired from message.updated
      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
      (callbacks.onMessageUpdated as jest.Mock).mockClear();

      processor.forceCompleteAll();

      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(1);

      const toolPart = updatedMessage?.parts.find(p => p.type === 'tool');
      if (!toolPart || toolPart.type !== 'tool') throw new Error('Expected tool part');
      expect(toolPart.state.status).toBe('error');
      if (toolPart.state.status !== 'error') throw new Error('Expected error status');
      expect(toolPart.state.error).toBe('Connection lost');
      expect(toolPart.state.time.start).toBe(2000);
    });
  });

  describe('question events', () => {
    it('should call onQuestionAsked with callId and requestId for tool-associated questions', () => {
      const callbacks: EventProcessorCallbacks = {
        onQuestionAsked: jest.fn(),
        onStandaloneQuestionAsked: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('question.asked', {
          id: 'req-1',
          sessionID: 'session-123',
          questions: [{ question: 'Pick one', header: 'Choice', options: [], multiple: false }],
          tool: { messageID: 'msg-1', callID: 'call-1' },
        })
      );

      expect(callbacks.onQuestionAsked).toHaveBeenCalledWith('req-1', 'call-1');
      expect(callbacks.onStandaloneQuestionAsked).not.toHaveBeenCalled();
    });

    it('should call onStandaloneQuestionAsked for questions without tool.callID', () => {
      const callbacks: EventProcessorCallbacks = {
        onQuestionAsked: jest.fn(),
        onStandaloneQuestionAsked: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      const questions = [
        {
          question: 'Ready?',
          header: 'Implement',
          options: [{ label: 'Yes', description: 'Go' }],
          custom: true,
        },
      ];

      processor.processEvent(
        createKilocodeEvent('question.asked', {
          id: 'req-2',
          sessionID: 'session-123',
          questions,
        })
      );

      expect(callbacks.onStandaloneQuestionAsked).toHaveBeenCalledWith('req-2', questions);
      expect(callbacks.onQuestionAsked).not.toHaveBeenCalled();
    });

    it('should call onQuestionResolved with requestId on question.rejected', () => {
      const callbacks: EventProcessorCallbacks = {
        onQuestionResolved: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('question.rejected', {
          sessionID: 'session-123',
          requestID: 'req-1',
        })
      );

      expect(callbacks.onQuestionResolved).toHaveBeenCalledWith('req-1');
    });

    it('should call onQuestionResolved with requestId on question.replied', () => {
      const callbacks: EventProcessorCallbacks = {
        onQuestionResolved: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('question.replied', {
          sessionID: 'session-123',
          requestID: 'req-1',
          answers: [['Yes']],
        })
      );

      expect(callbacks.onQuestionResolved).toHaveBeenCalledWith('req-1');
    });

    it('should not call onStandaloneQuestionAsked when questions array is missing', () => {
      const callbacks: EventProcessorCallbacks = {
        onQuestionAsked: jest.fn(),
        onStandaloneQuestionAsked: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('question.asked', {
          id: 'req-3',
          sessionID: 'session-123',
        })
      );

      expect(callbacks.onQuestionAsked).not.toHaveBeenCalled();
      expect(callbacks.onStandaloneQuestionAsked).not.toHaveBeenCalled();
    });
  });

  describe('termination events (interrupted, wrapper_disconnected, error)', () => {
    it('interrupted should stop streaming and force-complete messages without calling onError', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1'),
        })
      );

      processor.processEvent(createEvent('interrupted', { reason: 'Session stopped' }));

      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
    });

    it('wrapper_disconnected should stop streaming and force-complete messages without calling onError', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1'),
        })
      );

      processor.processEvent(createEvent('wrapper_disconnected', { reason: 'container died' }));

      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
    });

    it('bare error (fatal) should stop streaming and force-complete messages without calling onError', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('message.updated', {
          info: createAssistantInfo('msg-1'),
        })
      );

      processor.processEvent(createEvent('error', { error: 'Process killed', fatal: true }));

      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);
    });

    it('session.error after interrupted should be silently dropped', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(createEvent('interrupted', { reason: 'Session stopped' }));

      // session.error arrives as an aftershock (CLI dying)
      processor.processEvent(
        createKilocodeEvent('session.error', {
          sessionID: 'session-123',
          error: 'MessageAbortedError',
        })
      );

      expect(callbacks.onError).not.toHaveBeenCalled();
    });

    it('session.error without prior termination should still call onError', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('session.error', {
          sessionID: 'session-123',
          error: 'Something went wrong',
        })
      );

      expect(callbacks.onError).toHaveBeenCalledWith('Something went wrong', 'session-123');
    });

    it('clear() should reset terminated state', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );
      processor.processEvent(createEvent('interrupted', { reason: 'Session stopped' }));

      processor.clear();
      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('session.error', {
          sessionID: 'session-123',
          error: 'Real error',
        })
      );

      expect(callbacks.onError).toHaveBeenCalledWith('Real error', 'session-123');
    });

    it('session.error after interrupted + new busy status should call onError', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
        onError: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );
      processor.processEvent(createEvent('interrupted', { reason: 'Session stopped' }));

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('session.error', {
          sessionID: 'session-123',
          error: 'Real error from new execution',
        })
      );

      expect(callbacks.onError).toHaveBeenCalledWith(
        'Real error from new execution',
        'session-123'
      );
    });
  });

  describe('complete event (execution fully done)', () => {
    it('should stop streaming when complete event arrives', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      expect(callbacks.onStreamingChanged).toHaveBeenCalledWith(true);

      processor.processEvent(createEvent('complete', {}));

      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
    });

    it('should stop streaming only on complete, not on session.idle', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
        onSessionStatusChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'idle' },
        })
      );

      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamingChanged).toHaveBeenCalledWith(true);

      processor.processEvent(createEvent('complete', {}));

      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(2);
      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
    });

    it('should be a no-op when not streaming', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(createEvent('complete', {}));

      expect(callbacks.onStreamingChanged).not.toHaveBeenCalled();
    });

    it('full lifecycle: busy → idle → autocommit → complete', () => {
      const callbacks: EventProcessorCallbacks = {
        onStreamingChanged: jest.fn(),
        onSessionStatusChanged: jest.fn(),
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );
      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(true);

      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'idle' },
        })
      );
      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);

      processor.processEvent(
        createEvent('autocommit_started', { message: 'Committing...', messageId: 'msg-1' })
      );
      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);

      processor.processEvent(
        createEvent('autocommit_completed', {
          success: true,
          message: 'Done',
          messageId: 'msg-1',
          commitHash: 'abc123',
        })
      );
      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(1);

      processor.processEvent(createEvent('complete', {}));
      expect(callbacks.onStreamingChanged).toHaveBeenCalledTimes(2);
      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
    });
  });

  describe('autocommit events', () => {
    it('autocommit_started with messageId should fire onAutocommitUpdated with in_progress', () => {
      const callbacks: EventProcessorCallbacks = {
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createEvent('autocommit_started', {
          message: 'Generating commit message...',
          messageId: 'msg-42',
        })
      );

      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledWith(
        'msg-42',
        expect.objectContaining({
          status: 'in_progress',
          message: 'Generating commit message...',
          timestamp: expect.any(String),
        })
      );
    });

    it('autocommit_started without messageId should not fire callback', () => {
      const callbacks: EventProcessorCallbacks = {
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createEvent('autocommit_started', { message: 'Generating commit message...' })
      );

      expect(callbacks.onAutocommitUpdated).not.toHaveBeenCalled();
    });

    it('autocommit_started should use default message when none provided', () => {
      const callbacks: EventProcessorCallbacks = {
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(createEvent('autocommit_started', { messageId: 'msg-42' }));

      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledWith(
        'msg-42',
        expect.objectContaining({
          status: 'in_progress',
          message: 'Committing changes...',
        })
      );
    });

    it('autocommit_completed with success should fire onAutocommitUpdated with completed', () => {
      const callbacks: EventProcessorCallbacks = {
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createEvent('autocommit_completed', {
          success: true,
          message: 'Committed abc123',
          commitHash: 'abc123',
          commitMessage: 'fix: resolve race condition',
          messageId: 'msg-42',
        })
      );

      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledWith(
        'msg-42',
        expect.objectContaining({
          status: 'completed',
          message: 'Committed abc123',
          commitHash: 'abc123',
          commitMessage: 'fix: resolve race condition',
          timestamp: expect.any(String),
        })
      );
    });

    it('autocommit_completed with success: false should fire onAutocommitUpdated with failed', () => {
      const callbacks: EventProcessorCallbacks = {
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createEvent('autocommit_completed', {
          success: false,
          message: 'git push rejected',
          messageId: 'msg-42',
        })
      );

      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledWith(
        'msg-42',
        expect.objectContaining({
          status: 'failed',
          message: 'git push rejected',
        })
      );
    });

    it('autocommit_completed with skipped: true should not fire callback', () => {
      const callbacks: EventProcessorCallbacks = {
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createEvent('autocommit_completed', {
          success: true,
          skipped: true,
          messageId: 'msg-42',
        })
      );

      expect(callbacks.onAutocommitUpdated).not.toHaveBeenCalled();
    });

    it('autocommit_completed without messageId should not fire callback', () => {
      const callbacks: EventProcessorCallbacks = {
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createEvent('autocommit_completed', {
          success: true,
          message: 'Committed',
        })
      );

      expect(callbacks.onAutocommitUpdated).not.toHaveBeenCalled();
    });

    it('autocommit_completed should use default messages when none provided', () => {
      const callbacks: EventProcessorCallbacks = {
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createEvent('autocommit_completed', { success: true, messageId: 'msg-1' })
      );

      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledWith(
        'msg-1',
        expect.objectContaining({ status: 'completed', message: 'Changes committed' })
      );

      processor.processEvent(
        createEvent('autocommit_completed', { success: false, messageId: 'msg-2' })
      );

      expect(callbacks.onAutocommitUpdated).toHaveBeenCalledWith(
        'msg-2',
        expect.objectContaining({ status: 'failed', message: 'Commit failed' })
      );
    });
  });

  describe('invalid events', () => {
    it('should ignore events with unknown types', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(createKilocodeEvent('unknown.event', { foo: 'bar' }));

      expect(callbacks.onMessageUpdated).not.toHaveBeenCalled();
    });

    it('should ignore invalid event structures', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent({ invalid: true } as unknown as CloudAgentEvent);

      expect(callbacks.onMessageUpdated).not.toHaveBeenCalled();
    });

    it('should ignore malformed nested payloads without throwing or corrupting state', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageUpdated: jest.fn(),
        onMessageCompleted: jest.fn(),
        onPartUpdated: jest.fn(),
        onPartRemoved: jest.fn(),
        onSessionStatusChanged: jest.fn(),
        onSessionCreated: jest.fn(),
        onSessionUpdated: jest.fn(),
        onError: jest.fn(),
        onQuestionAsked: jest.fn(),
        onQuestionResolved: jest.fn(),
        onAutocommitUpdated: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );

      const malformedEvents: CloudAgentEvent[] = [
        createKilocodeEvent('message.updated', null),
        createKilocodeEvent('message.updated', { info: null }),
        createKilocodeEvent('message.updated', { info: {} }),
        createKilocodeEvent('message.part.updated', null),
        createKilocodeEvent('message.part.updated', { part: null }),
        createKilocodeEvent('message.part.updated', { part: { id: 'part-1' } }),
        createKilocodeEvent('message.part.removed', null),
        createKilocodeEvent('message.part.removed', { sessionID: 'session-123' }),
        createKilocodeEvent('session.status', null),
        createKilocodeEvent('session.status', { sessionID: 'session-123', status: null }),
        createKilocodeEvent('session.status', { sessionID: 'session-123' }),
        createKilocodeEvent('session.created', null),
        createKilocodeEvent('session.created', { info: null }),
        createKilocodeEvent('session.updated', null),
        createKilocodeEvent('session.error', null),
        createKilocodeEvent('question.asked', null),
        createKilocodeEvent('question.replied', null),
        createKilocodeEvent('session.turn.close', null),
        createKilocodeEvent('autocommit_started', null),
        createKilocodeEvent('autocommit_completed', null),
      ];

      for (const event of malformedEvents) {
        expect(() => processor.processEvent(event)).not.toThrow();
      }

      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessageCompleted).not.toHaveBeenCalled();
      expect(callbacks.onPartUpdated).not.toHaveBeenCalled();
      expect(callbacks.onPartRemoved).not.toHaveBeenCalled();
      expect(callbacks.onSessionStatusChanged).not.toHaveBeenCalled();
      expect(callbacks.onSessionCreated).not.toHaveBeenCalled();
      expect(callbacks.onSessionUpdated).not.toHaveBeenCalled();
      expect(callbacks.onQuestionAsked).not.toHaveBeenCalled();
      expect(callbacks.onQuestionResolved).not.toHaveBeenCalled();
      expect(callbacks.onAutocommitUpdated).not.toHaveBeenCalled();
      expect(callbacks.onError).toHaveBeenCalledWith('Session error occurred', undefined);

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );
      expect(callbacks.onMessageUpdated).toHaveBeenCalledTimes(2);
    });

    it('should tolerate missing or non-object data in terminal events', () => {
      const callbacks: EventProcessorCallbacks = {
        onMessageCompleted: jest.fn(),
        onStreamingChanged: jest.fn(),
        onBranchChanged: jest.fn(),
      };
      const processor = createEventProcessor({ callbacks });

      processor.processEvent(
        createKilocodeEvent('message.updated', { info: createAssistantInfo('msg-1') })
      );
      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );

      expect(() => processor.processEvent(createEvent('interrupted', null))).not.toThrow();
      expect(callbacks.onMessageCompleted).toHaveBeenCalledTimes(1);

      processor.clear();
      processor.processEvent(
        createKilocodeEvent('session.status', {
          sessionID: 'session-123',
          status: { type: 'busy' },
        })
      );
      expect(() => processor.processEvent(createEvent('error', null))).not.toThrow();
      expect(() => processor.processEvent(createEvent('complete', 42))).not.toThrow();
      expect(() =>
        processor.processEvent(createEvent('wrapper_disconnected', undefined))
      ).not.toThrow();
      expect(callbacks.onBranchChanged).not.toHaveBeenCalled();
      expect(callbacks.onStreamingChanged).toHaveBeenLastCalledWith(false);
    });
  });
});
