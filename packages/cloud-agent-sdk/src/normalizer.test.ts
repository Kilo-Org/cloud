import { normalize, normalizeCliEvent, isChatEvent } from './normalizer';
import {
  PREPARATION_OUTPUT_MAX_LENGTH,
  PREPARATION_OUTPUT_TAIL_MAX_BYTES,
  PREPARATION_SNAPSHOT_TIMESTAMP_MAX,
} from './limits';
import {
  preparingDataSchema,
  REMOTE_COMMAND_MAX_COMMANDS,
  REMOTE_COMMAND_MAX_HINTS,
  SESSION_INTERACTION_MAX_STRING_LENGTH,
  SESSION_QUEUE_MAX_IDS,
  SESSION_QUESTION_MAX_OPTIONS,
  SESSION_QUESTION_MAX_QUESTIONS,
  SESSION_SUGGESTION_MAX_ACTIONS,
} from './schemas';
import type { CloudAgentEvent } from './schemas';

function createRaw(streamEventType: string, data: unknown, sessionId = 'ses-1'): CloudAgentEvent {
  return {
    eventId: 1,
    executionId: 'exec-1',
    sessionId,
    streamEventType,
    timestamp: new Date().toISOString(),
    data,
  };
}

function createKilocode(type: string, properties: unknown, sessionId = 'ses-1'): CloudAgentEvent {
  return createRaw('kilocode', { type, properties }, sessionId);
}

describe('normalize', () => {
  it('normalizes string-encoded assistant errors in live native updates', () => {
    expect(
      normalizeCliEvent('message.updated', {
        info: {
          id: 'msg_assistant',
          sessionID: 'ses_root',
          role: 'assistant',
          time: { created: 1 },
          error: 'Interrupted',
        },
      })
    ).toMatchObject({
      type: 'message.updated',
      info: { error: { name: 'UnknownError', data: { message: 'Interrupted' } } },
    });
  });

  it.each([
    'The message was interrupted by the user',
    '[BYOK] The message was interrupted by the user',
  ])('maps the worker user-interrupt string %j to MessageAbortedError', error => {
    expect(
      normalizeCliEvent('message.updated', {
        info: {
          id: 'msg_assistant',
          sessionID: 'ses_root',
          role: 'assistant',
          time: { created: 1 },
          error,
        },
      })
    ).toMatchObject({
      type: 'message.updated',
      info: { error: { name: 'MessageAbortedError', data: { message: error } } },
    });
  });

  describe('envelope unwrapping', () => {
    it('unwraps kilocode-wrapped events', () => {
      const raw = createKilocode('session.idle', { sessionID: 'sid-1' });
      expect(normalize(raw)).toEqual({
        type: 'session.idle',
        sessionId: 'sid-1',
      });
    });

    it('unwraps kilocode payloads that also carry an ingest-compat event field', () => {
      const raw = createRaw('kilocode', {
        type: 'session.idle',
        event: 'session.idle',
        properties: { sessionID: 'sid-1' },
      });
      expect(normalize(raw)).toEqual({
        type: 'session.idle',
        sessionId: 'sid-1',
      });
    });

    it('drops kilocode payloads that only have event, not type', () => {
      const raw = createRaw('kilocode', {
        event: 'session.idle',
        properties: { sessionID: 'sid-1' },
      });
      expect(normalize(raw)).toBeNull();
    });

    it('handles direct (non-kilocode) events', () => {
      const raw = createRaw('session.idle', { sessionID: 'sid-1' });
      expect(normalize(raw)).toEqual({
        type: 'session.idle',
        sessionId: 'sid-1',
      });
    });

    it('returns null for invalid events missing required fields', () => {
      const invalid = {
        streamEventType: 'session.idle',
        data: {},
      } as unknown as CloudAgentEvent;
      expect(normalize(invalid)).toBeNull();
    });

    it('normalizes events without executionId', () => {
      const { executionId, ...rawWithoutExecId } = createRaw('session.idle', {
        sessionID: 'sid-1',
      });
      void executionId;
      expect(normalize(rawWithoutExecId as CloudAgentEvent)).toEqual({
        type: 'session.idle',
        sessionId: 'sid-1',
      });
    });

    it('normalizes events with executionId null', () => {
      const raw = { ...createRaw('session.idle', { sessionID: 'sid-1' }), executionId: null };
      expect(normalize(raw as CloudAgentEvent)).toEqual({
        type: 'session.idle',
        sessionId: 'sid-1',
      });
    });
  });

  describe('message.updated', () => {
    it('normalizes valid message.updated with full info', () => {
      const info = {
        id: 'msg-1',
        sessionID: 'ses-1',
        role: 'assistant',
        time: { created: 1 },
      };
      const result = normalize(createRaw('message.updated', { info }));
      expect(result).toEqual({ type: 'message.updated', info });
    });

    it('returns null when info carries no role', () => {
      expect(
        normalize(
          createRaw('message.updated', {
            info: { id: 'msg-1', sessionID: 'ses-1', time: { created: 1 } },
          })
        )
      ).toBeNull();
    });

    it.each(['', 42, null])('returns null when info.role is %p', role => {
      const info = { id: 'msg-1', sessionID: 'ses-1', role, time: { created: 1 } };
      expect(normalize(createRaw('message.updated', { info }))).toBeNull();
    });

    it.each([undefined, null, 'today', {}, { created: '1' }])(
      'returns null when info.time is %p',
      time => {
        const info = { id: 'msg-1', sessionID: 'ses-1', role: 'assistant', time };
        expect(normalize(createRaw('message.updated', { info }))).toBeNull();
      }
    );

    it('returns null when info.time.completed is not a number', () => {
      const info = {
        id: 'msg-1',
        sessionID: 'ses-1',
        role: 'assistant',
        time: { created: 1, completed: 'soon' },
      };
      expect(normalize(createRaw('message.updated', { info }))).toBeNull();
    });

    it('keeps a user message that carries its created time', () => {
      const info = { id: 'msg-1', sessionID: 'ses-1', role: 'user', time: { created: 2 } };
      expect(normalize(createRaw('message.updated', { info }))).toEqual({
        type: 'message.updated',
        info,
      });
    });

    it('keeps a message whose role is not user or assistant', () => {
      const info = { id: 'msg-1', sessionID: 'ses-1', role: 'system', time: { created: 3 } };
      expect(normalize(createRaw('message.updated', { info }))).toEqual({
        type: 'message.updated',
        info,
      });
    });

    it('returns null when info is missing', () => {
      expect(normalize(createRaw('message.updated', {}))).toBeNull();
    });

    it('returns null when info.id is missing', () => {
      expect(
        normalize(
          createRaw('message.updated', {
            info: { sessionID: 'ses-1', role: 'assistant', time: { created: 1 } },
          })
        )
      ).toBeNull();
    });

    it('returns null when info.sessionID is missing', () => {
      expect(
        normalize(
          createRaw('message.updated', {
            info: { id: 'msg-1', role: 'assistant', time: { created: 1 } },
          })
        )
      ).toBeNull();
    });

    it('returns null when info.id is not a string', () => {
      expect(
        normalize(
          createRaw('message.updated', {
            info: { id: 123, sessionID: 'ses-1', role: 'assistant', time: { created: 1 } },
          })
        )
      ).toBeNull();
    });

    it('returns null when info.sessionID is not a string', () => {
      expect(
        normalize(
          createRaw('message.updated', {
            info: { id: 'msg-1', sessionID: 123, role: 'assistant', time: { created: 1 } },
          })
        )
      ).toBeNull();
    });
  });

  describe('message.part.updated', () => {
    it('normalizes valid part update', () => {
      const part = {
        id: 'p-1',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'text',
      };
      const result = normalize(createRaw('message.part.updated', { part }));
      expect(result).toEqual({
        type: 'message.part.updated',
        part,
      });
    });

    it('returns null when part is missing', () => {
      expect(normalize(createRaw('message.part.updated', {}))).toBeNull();
    });

    it('returns null when part.id is missing', () => {
      const part = { sessionID: 'ses-1', messageID: 'msg-1' };
      expect(normalize(createRaw('message.part.updated', { part }))).toBeNull();
    });

    it('returns null when part.sessionID is missing', () => {
      const part = { id: 'p-1', messageID: 'msg-1' };
      expect(normalize(createRaw('message.part.updated', { part }))).toBeNull();
    });

    it('returns null when part.messageID is missing', () => {
      const part = { id: 'p-1', sessionID: 'ses-1' };
      expect(normalize(createRaw('message.part.updated', { part }))).toBeNull();
    });

    it('returns null when part.id is not a string', () => {
      const part = { id: 1, sessionID: 'ses-1', messageID: 'msg-1' };
      expect(normalize(createRaw('message.part.updated', { part }))).toBeNull();
    });

    it('returns null when part.sessionID is not a string', () => {
      const part = { id: 'p-1', sessionID: 1, messageID: 'msg-1' };
      expect(normalize(createRaw('message.part.updated', { part }))).toBeNull();
    });

    it('returns null when part.messageID is not a string', () => {
      const part = { id: 'p-1', sessionID: 'ses-1', messageID: 1 };
      expect(normalize(createRaw('message.part.updated', { part }))).toBeNull();
    });

    it('carries the event time so downstream merges can order by event time', () => {
      const part = {
        id: 'p-1',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'tool',
        state: { status: 'running' },
      };
      const result = normalize(
        createRaw('message.part.updated', { part, time: 1_772_214_640_111 })
      );
      expect(result).toEqual({
        type: 'message.part.updated',
        part,
        time: 1_772_214_640_111,
      });
    });

    it('omits the event time when the wire payload has none', () => {
      const part = {
        id: 'p-1',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'text',
      };
      const result = normalize(createRaw('message.part.updated', { part }));
      // Assert the normalized shape first: `not.toHaveProperty` alone passes
      // for a null result, so it cannot prove the event was recognized.
      expect(result).toEqual({ type: 'message.part.updated', part });
      expect(Object.hasOwn(result as object, 'time')).toBe(false);
    });

    it('returns null for a tool part with no readable state', () => {
      const base = { id: 'p-1', sessionID: 'ses-1', messageID: 'msg-1', type: 'tool' };
      const states: unknown[] = [
        undefined,
        null,
        [],
        'running',
        {},
        { status: 42 },
        { status: '' },
      ];

      for (const state of states) {
        const part = state === undefined ? base : { ...base, state };
        expect(normalize(createRaw('message.part.updated', { part }))).toBeNull();
      }
    });

    it('keeps a tool part whose state carries a non-empty status string', () => {
      const part = {
        id: 'p-1',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'tool',
        state: { status: 'completed', attachments: 'not-an-array' },
      };

      // The state's identity is what the boundary checks; its contents are
      // reduced at the chat-processor seam.
      expect(normalize(createRaw('message.part.updated', { part }))).toEqual({
        type: 'message.part.updated',
        part,
      });
    });
  });

  describe('message.part.delta', () => {
    it('normalizes valid delta with field name mapping', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 'p-1',
        field: 'text',
        delta: 'hello ',
      };
      const result = normalize(createKilocode('message.part.delta', data));
      expect(result).toEqual({
        type: 'message.part.delta',
        sessionId: 'ses-1',
        messageId: 'msg-1',
        partId: 'p-1',
        field: 'text',
        delta: 'hello ',
      });
    });

    it('normalizes direct (non-kilocode) delta event', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 'p-1',
        field: 'text',
        delta: 'world',
      };
      const result = normalize(createRaw('message.part.delta', data));
      expect(result).toEqual({
        type: 'message.part.delta',
        sessionId: 'ses-1',
        messageId: 'msg-1',
        partId: 'p-1',
        field: 'text',
        delta: 'world',
      });
    });

    it('returns null when sessionID is missing', () => {
      const data = {
        messageID: 'msg-1',
        partID: 'p-1',
        field: 'text',
        delta: 'x',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when messageID is missing', () => {
      const data = {
        sessionID: 'ses-1',
        partID: 'p-1',
        field: 'text',
        delta: 'x',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when partID is missing', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        field: 'text',
        delta: 'x',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when sessionID is not a string', () => {
      const data = {
        sessionID: 123,
        messageID: 'msg-1',
        partID: 'p-1',
        field: 'text',
        delta: 'x',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when messageID is not a string', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 123,
        partID: 'p-1',
        field: 'text',
        delta: 'x',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when partID is not a string', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 123,
        field: 'text',
        delta: 'x',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when field is missing', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 'p-1',
        delta: 'x',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when field is not a string', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 'p-1',
        field: 42,
        delta: 'x',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when delta is missing', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 'p-1',
        field: 'text',
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });

    it('returns null when delta is not a string', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 'p-1',
        field: 'text',
        delta: 42,
      };
      expect(normalize(createRaw('message.part.delta', data))).toBeNull();
    });
  });

  describe('message.part.removed', () => {
    it('normalizes with field name mapping (sessionID → sessionId, etc.)', () => {
      const data = { sessionID: 'ses-1', messageID: 'msg-1', partID: 'p-1' };
      const result = normalize(createRaw('message.part.removed', data));
      expect(result).toEqual({
        type: 'message.part.removed',
        sessionId: 'ses-1',
        messageId: 'msg-1',
        partId: 'p-1',
      });
    });

    it('returns null when sessionID is missing', () => {
      expect(
        normalize(
          createRaw('message.part.removed', {
            messageID: 'msg-1',
            partID: 'p-1',
          })
        )
      ).toBeNull();
    });

    it('returns null when messageID is missing', () => {
      expect(
        normalize(
          createRaw('message.part.removed', {
            sessionID: 'ses-1',
            partID: 'p-1',
          })
        )
      ).toBeNull();
    });

    it('returns null when partID is missing', () => {
      expect(
        normalize(
          createRaw('message.part.removed', {
            sessionID: 'ses-1',
            messageID: 'msg-1',
          })
        )
      ).toBeNull();
    });

    it('returns null when sessionID is not a string', () => {
      expect(
        normalize(
          createRaw('message.part.removed', {
            sessionID: 1,
            messageID: 'msg-1',
            partID: 'p-1',
          })
        )
      ).toBeNull();
    });

    it('returns null when messageID is not a string', () => {
      expect(
        normalize(
          createRaw('message.part.removed', {
            sessionID: 'ses-1',
            messageID: 1,
            partID: 'p-1',
          })
        )
      ).toBeNull();
    });

    it('returns null when partID is not a string', () => {
      expect(
        normalize(
          createRaw('message.part.removed', {
            sessionID: 'ses-1',
            messageID: 'msg-1',
            partID: 1,
          })
        )
      ).toBeNull();
    });
  });

  describe('message.removed', () => {
    it('normalizes with field name mapping (sessionID → sessionId, etc.)', () => {
      const result = normalize(
        createRaw('message.removed', { sessionID: 'ses-1', messageID: 'msg-1' })
      );
      expect(result).toEqual({
        type: 'message.removed',
        sessionId: 'ses-1',
        messageId: 'msg-1',
      });
    });

    it('is routed as a chat event so storage receives the removal', () => {
      const result = normalize(
        createRaw('message.removed', { sessionID: 'ses-1', messageID: 'msg-1' })
      );
      expect(result !== null && isChatEvent(result)).toBe(true);
    });

    it('returns null when sessionID is missing', () => {
      expect(normalize(createRaw('message.removed', { messageID: 'msg-1' }))).toBeNull();
    });

    it('returns null when messageID is missing', () => {
      expect(normalize(createRaw('message.removed', { sessionID: 'ses-1' }))).toBeNull();
    });

    it('returns null when messageID is not a string', () => {
      expect(
        normalize(createRaw('message.removed', { sessionID: 'ses-1', messageID: 1 }))
      ).toBeNull();
    });
  });

  describe('session.status', () => {
    it('normalizes valid busy status', () => {
      const result = normalize(
        createRaw('session.status', {
          sessionID: 'ses-1',
          status: { type: 'busy' },
        })
      );
      expect(result).toEqual({
        type: 'session.status',
        sessionId: 'ses-1',
        status: { type: 'busy' },
      });
    });

    it('normalizes valid idle status', () => {
      const result = normalize(
        createRaw('session.status', {
          sessionID: 'ses-1',
          status: { type: 'idle' },
        })
      );
      expect(result).toEqual({
        type: 'session.status',
        sessionId: 'ses-1',
        status: { type: 'idle' },
      });
    });

    it('keeps a question status so the live transition reaches consumers', () => {
      const result = normalize(
        createRaw('session.status', {
          sessionID: 'ses-1',
          status: { type: 'question' },
        })
      );
      expect(result).toEqual({
        type: 'session.status',
        sessionId: 'ses-1',
        status: { type: 'question' },
      });
    });

    it('keeps a status type this SDK does not know yet', () => {
      const status = { type: 'offline', requestID: 'que_1', message: 'Kilo is offline' };
      const result = normalize(
        createRaw('session.status', {
          sessionID: 'ses-1',
          status,
        })
      );
      expect(result).toEqual({
        type: 'session.status',
        sessionId: 'ses-1',
        status,
      });
    });

    it('returns null when sessionID is missing', () => {
      expect(normalize(createRaw('session.status', { status: { type: 'busy' } }))).toBeNull();
    });

    it('returns null when status is missing', () => {
      expect(normalize(createRaw('session.status', { sessionID: 'ses-1' }))).toBeNull();
    });

    it.each([null, 'busy', {}])('returns null when status payload is malformed: %p', status => {
      expect(normalize(createRaw('session.status', { sessionID: 'ses-1', status }))).toBeNull();
    });
  });

  describe('session.created', () => {
    it('normalizes valid session.created', () => {
      const result = normalize(
        createRaw('session.created', { info: { id: 'ses-1', title: 'Test Session' } })
      );
      expect(result).toEqual({
        type: 'session.created',
        info: { id: 'ses-1', parentID: undefined, title: 'Test Session' },
      });
    });

    it('extracts parentID from session.created', () => {
      const result = normalize(
        createRaw('session.created', { info: { id: 'child-1', parentID: 'ses-1' } })
      );
      expect(result).toEqual({
        type: 'session.created',
        info: { id: 'child-1', parentID: 'ses-1' },
      });
    });

    it('preserves session model identity from session.created', () => {
      const result = normalize(
        createRaw('session.created', {
          info: {
            id: 'ses-1',
            model: {
              providerID: 'custom-provider',
              id: 'deployment/model.v1',
              variant: 'thinking',
            },
          },
        })
      );

      expect(result).toEqual({
        type: 'session.created',
        info: {
          id: 'ses-1',
          parentID: undefined,
          model: {
            providerID: 'custom-provider',
            id: 'deployment/model.v1',
            variant: 'thinking',
          },
        },
      });
    });

    it('omits malformed session model metadata without dropping the event', () => {
      const result = normalizeCliEvent('session.created', {
        info: { id: 'ses-1', model: { providerID: 'openai', id: 42 } },
      });

      expect(result).toEqual({
        type: 'session.created',
        info: { id: 'ses-1', parentID: undefined },
      });
    });

    it('returns null when info is missing', () => {
      expect(normalize(createRaw('session.created', {}))).toBeNull();
    });

    it('returns null when info.id is missing', () => {
      expect(normalize(createRaw('session.created', { info: { title: 'No ID' } }))).toBeNull();
    });
  });

  describe('session.updated', () => {
    it('normalizes valid session.updated', () => {
      const result = normalize(
        createRaw('session.updated', { info: { id: 'ses-1', title: 'Updated Session' } })
      );
      expect(result).toEqual({
        type: 'session.updated',
        info: { id: 'ses-1', parentID: undefined, title: 'Updated Session' },
      });
    });

    it('preserves session model identity from session.updated', () => {
      const result = normalizeCliEvent('session.updated', {
        info: {
          id: 'ses-1',
          model: { providerID: 'openai', id: 'gpt-5.1' },
        },
      });

      expect(result).toEqual({
        type: 'session.updated',
        info: {
          id: 'ses-1',
          parentID: undefined,
          model: { providerID: 'openai', id: 'gpt-5.1' },
        },
      });
    });

    it('returns null when info is missing', () => {
      expect(normalize(createRaw('session.updated', {}))).toBeNull();
    });

    it('returns null when info.id is missing', () => {
      expect(normalize(createRaw('session.updated', { info: { title: 'No ID' } }))).toBeNull();
    });

    it('projects a valid goal with a reason from metadata[kilo.goal]', () => {
      const result = normalizeCliEvent('session.updated', {
        info: {
          id: 'ses-1',
          metadata: {
            'kilo.goal': { text: 'Ship the slice', status: 'active', reason: 'In review' },
          },
        },
      });

      expect(result).toEqual({
        type: 'session.updated',
        info: {
          id: 'ses-1',
          parentID: undefined,
          goal: { text: 'Ship the slice', status: 'active', reason: 'In review' },
        },
      });
    });

    it('projects a goal from nested metadata.kilo.goal', () => {
      const result = normalizeCliEvent('session.updated', {
        info: {
          id: 'ses-1',
          metadata: { kilo: { goal: { text: 'Nested goal', status: 'paused' } } },
        },
      });

      expect(result).toEqual({
        type: 'session.updated',
        info: {
          id: 'ses-1',
          parentID: undefined,
          goal: { text: 'Nested goal', status: 'paused' },
        },
      });
    });

    it('projects every goal status value', () => {
      const statuses = ['active', 'complete', 'blocked', 'paused'] as const;
      for (const status of statuses) {
        const result = normalizeCliEvent('session.updated', {
          info: { id: 'ses-1', metadata: { 'kilo.goal': { text: 'Goal', status } } },
        });
        expect(result).toEqual({
          type: 'session.updated',
          info: { id: 'ses-1', parentID: undefined, goal: { text: 'Goal', status } },
        });
      }
    });

    it('drops a goal with an unknown status', () => {
      const result = normalizeCliEvent('session.updated', {
        info: {
          id: 'ses-1',
          metadata: { 'kilo.goal': { text: 'Goal', status: 'done' } },
        },
      });

      expect(result).toEqual({
        type: 'session.updated',
        info: { id: 'ses-1', parentID: undefined },
      });
    });

    it('drops a goal with empty or missing text', () => {
      const empty = normalizeCliEvent('session.updated', {
        info: { id: 'ses-1', metadata: { 'kilo.goal': { text: '', status: 'active' } } },
      });
      const missing = normalizeCliEvent('session.updated', {
        info: { id: 'ses-1', metadata: { 'kilo.goal': { status: 'active' } } },
      });

      expect(empty).toEqual({
        type: 'session.updated',
        info: { id: 'ses-1', parentID: undefined },
      });
      expect(missing).toEqual({
        type: 'session.updated',
        info: { id: 'ses-1', parentID: undefined },
      });
    });

    it('keeps the goal key absent when metadata has no goal', () => {
      const result = normalizeCliEvent('session.updated', {
        info: { id: 'ses-1', metadata: { other: true } },
      });

      expect(result).toEqual({
        type: 'session.updated',
        info: { id: 'ses-1', parentID: undefined },
      });
      expect((result as { info: Record<string, unknown> }).info).not.toHaveProperty('goal');
    });

    it('does not throw on malformed metadata and drops the goal', () => {
      const cases: Array<Record<string, unknown> | null | string | number> = [
        { 'kilo.goal': null },
        { 'kilo.goal': 'not-an-object' },
        { kilo: null },
        { kilo: 'not-an-object' },
        null,
        'metadata-string',
        42,
      ];

      for (const metadata of cases) {
        const result = normalizeCliEvent('session.updated', {
          info: { id: 'ses-1', metadata },
        });
        expect(result).toEqual({
          type: 'session.updated',
          info: { id: 'ses-1', parentID: undefined },
        });
      }
    });

    it('drops an empty reason while keeping the goal', () => {
      const result = normalizeCliEvent('session.updated', {
        info: {
          id: 'ses-1',
          metadata: { 'kilo.goal': { text: 'Goal', status: 'active', reason: '' } },
        },
      });

      expect(result).toEqual({
        type: 'session.updated',
        info: { id: 'ses-1', parentID: undefined, goal: { text: 'Goal', status: 'active' } },
      });
    });
  });

  describe('session.error', () => {
    it('extracts error string and optional sessionId', () => {
      const result = normalize(
        createRaw('session.error', {
          error: 'Something broke',
          sessionID: 'ses-1',
        })
      );
      expect(result).toEqual({
        type: 'session.error',
        error: 'Something broke',
        sessionId: 'ses-1',
      });
    });

    it('falls back to Unknown error for non-string non-object error', () => {
      const result = normalize(createRaw('session.error', { error: 42 }));
      expect(result).toEqual({
        type: 'session.error',
        error: 'Unknown error',
        sessionId: undefined,
      });
    });

    it('defaults to Unknown error when error field is missing', () => {
      const result = normalize(createRaw('session.error', {}));
      expect(result).toEqual({
        type: 'session.error',
        error: 'Unknown error',
        sessionId: undefined,
      });
    });

    it('omits sessionId when sessionID is not a string', () => {
      const result = normalize(createRaw('session.error', { error: 'fail', sessionID: 123 }));
      expect(result).toEqual({
        type: 'session.error',
        error: 'fail',
        sessionId: undefined,
      });
    });

    it('extracts message from structured error object with data.message', () => {
      const result = normalize(
        createRaw('session.error', {
          error: {
            name: 'UnknownError',
            data: { message: 'Model not found: kilo-auto/balanced.' },
          },
        })
      );
      expect(result).toEqual({
        type: 'session.error',
        error: 'Model not found: kilo-auto/balanced.',
        sessionId: undefined,
      });
    });

    it('extracts message from error object with direct message field', () => {
      const result = normalize(
        createRaw('session.error', {
          error: { message: 'Something went wrong' },
        })
      );
      expect(result).toEqual({
        type: 'session.error',
        error: 'Something went wrong',
        sessionId: undefined,
      });
    });

    it('falls back to Unknown error for null error', () => {
      const result = normalize(createRaw('session.error', { error: null }));
      expect(result).toEqual({
        type: 'session.error',
        error: 'Unknown error',
        sessionId: undefined,
      });
    });
  });

  describe('session.idle', () => {
    it('normalizes valid session.idle', () => {
      const result = normalize(createRaw('session.idle', { sessionID: 'ses-1' }));
      expect(result).toEqual({ type: 'session.idle', sessionId: 'ses-1' });
    });

    it('returns null when sessionID is missing', () => {
      expect(normalize(createRaw('session.idle', {}))).toBeNull();
    });
  });

  describe('session.turn.close', () => {
    it('extracts optional sessionId and reason', () => {
      const result = normalize(
        createRaw('session.turn.close', { sessionID: 'ses-1', reason: 'done' })
      );
      expect(result).toEqual({
        type: 'session.turn.close',
        sessionId: 'ses-1',
        reason: 'done',
      });
    });

    it('has undefined sessionId and reason when data is empty', () => {
      const result = normalize(createRaw('session.turn.close', {}));
      expect(result).toEqual({
        type: 'session.turn.close',
        sessionId: undefined,
        reason: undefined,
      });
    });

    it('ignores non-string sessionID and reason', () => {
      const result = normalize(createRaw('session.turn.close', { sessionID: 123, reason: true }));
      expect(result).toEqual({
        type: 'session.turn.close',
        sessionId: undefined,
        reason: undefined,
      });
    });
  });

  it.each([{ queued: ['m1', 'm2'] }, { queued: [] }])(
    'ignores Kilo queue snapshots in Cloud events (queued: $queued)',
    ({ queued }) => {
      const data = { sessionID: 'ses-1', queued };
      expect(normalize(createRaw('session.queue.changed', data))).toBeNull();
      expect(normalize(createKilocode('session.queue.changed', data))).toBeNull();
    }
  );

  describe('session.queue.changed', () => {
    // The upstream boundary tests use Cloud-shaped fixtures; validate the CLI payload instead.
    const normalize = ({ streamEventType, data }: CloudAgentEvent) =>
      normalizeCliEvent(streamEventType, data);

    it('normalizes a populated snapshot with sessionId and queued list', () => {
      const result = normalize(
        createRaw('session.queue.changed', { sessionID: 'ses-1', queued: ['m1', 'm2', 'm3'] })
      );
      expect(result).toEqual({
        type: 'queue.changed',
        sessionId: 'ses-1',
        queued: ['m1', 'm2', 'm3'],
      });
    });

    it('normalizes an empty snapshot (replay-on-subscribe empty case)', () => {
      const result = normalizeCliEvent('session.queue.changed', { sessionID: 'ses-1', queued: [] });
      expect(result).toEqual({
        type: 'queue.changed',
        sessionId: 'ses-1',
        queued: [],
      });
    });

    it('returns null when sessionID is missing', () => {
      expect(normalizeCliEvent('session.queue.changed', { queued: ['m1'] })).toBeNull();
    });

    it('returns null when sessionID is not a string', () => {
      expect(normalizeCliEvent('session.queue.changed', { sessionID: 42, queued: [] })).toBeNull();
    });

    it('returns null when queued is missing', () => {
      expect(normalizeCliEvent('session.queue.changed', { sessionID: 'ses-1' })).toBeNull();
    });

    it('returns null when queued is not an array', () => {
      expect(
        normalizeCliEvent('session.queue.changed', { sessionID: 'ses-1', queued: 'm1' })
      ).toBeNull();
    });

    it('accepts a snapshot exactly at the ID limit', () => {
      const queued = Array.from({ length: SESSION_QUEUE_MAX_IDS }, (_, index) => `m${index}`);
      const result = normalize(createRaw('session.queue.changed', { sessionID: 'ses-1', queued }));
      expect(result).toEqual({ type: 'queue.changed', sessionId: 'ses-1', queued });
    });

    it('returns null when the snapshot exceeds the ID limit', () => {
      const queued = Array.from({ length: SESSION_QUEUE_MAX_IDS + 1 }, (_, index) => `m${index}`);
      expect(
        normalize(createRaw('session.queue.changed', { sessionID: 'ses-1', queued }))
      ).toBeNull();
    });

    it('is classified as a ServiceEvent, not a ChatEvent', () => {
      const result = normalizeCliEvent('session.queue.changed', {
        sessionID: 'ses-1',
        queued: ['m1'],
      });
      expect(result).not.toBeNull();
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('question.asked', () => {
    const question = {
      question: 'Continue?',
      header: 'Approval',
      options: [{ label: 'Yes', description: 'Run the command' }],
    };

    it('extracts requestId and questions from tool.callID', () => {
      const data = {
        id: 'q-1',
        tool: { callID: 'call-1' },
        questions: [question],
      };
      const result = normalize(createRaw('question.asked', data));
      expect(result).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: [question],
      });
    });

    it('works when tool is absent', () => {
      const data = { id: 'q-1', questions: [question] };
      const result = normalize(createRaw('question.asked', data));
      expect(result).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: [question],
      });
    });

    it('keeps the valid prefix and stops at the first malformed entry', () => {
      const data = {
        id: 'q-1',
        questions: [question, { text: 'Continue?' }, question],
      };
      const result = normalize(createRaw('question.asked', data));
      expect(result).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: [question],
      });
    });

    it('keeps only the shared QuestionInfo fields', () => {
      const data = {
        id: 'q-1',
        questions: [{ ...question, extra: 'ignored' }],
      };
      const result = normalize(createRaw('question.asked', data));
      expect(result).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: [question],
      });
    });

    it('treats a list whose first entry is malformed as unreadable', () => {
      const data = { id: 'q-1', questions: [{ header: 'Approval' }, question] };
      const result = normalize(createRaw('question.asked', data));
      expect(result).toEqual({ type: 'question.unreadable', requestId: 'q-1' });
    });

    it('treats an empty questions array as unreadable', () => {
      const data = { id: 'q-1', questions: [] };
      const result = normalize(createRaw('question.asked', data));
      expect(result).toEqual({ type: 'question.unreadable', requestId: 'q-1' });
    });

    it('keeps a readable list when the tool call id cannot be read', () => {
      const data = { id: 'q-1', tool: null, questions: [question] };
      const result = normalize(createRaw('question.asked', data));
      expect(result).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: [question],
      });
    });

    it('treats a question list that is not an array as unreadable', () => {
      const data = { id: 'q-1', questions: 'not-an-array' };
      const result = normalize(createRaw('question.asked', data));
      expect(result).toEqual({ type: 'question.unreadable', requestId: 'q-1' });
    });

    it('keeps every question in a list exactly at the maximum', () => {
      const questions = Array.from({ length: SESSION_QUESTION_MAX_QUESTIONS }, (_, index) => ({
        question: `Continue step ${index}?`,
        header: `Step ${index}`,
        options: [{ label: 'Yes', description: 'Continue' }],
      }));
      const result = normalize(createRaw('question.asked', { id: 'q-1', questions }));
      expect(result).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: questions.map(entry => ({
          question: entry.question,
          header: entry.header,
          options: [{ label: 'Yes', description: 'Continue' }],
        })),
      });
    });

    it('keeps every option of a question exactly at the maximum', () => {
      const options = Array.from({ length: SESSION_QUESTION_MAX_OPTIONS }, (_, index) => ({
        label: `Option ${index}`,
        description: `Runs option ${index}`,
      }));
      const questions = [{ question: 'Which option?', header: 'Options', options }];
      const result = normalize(createRaw('question.asked', { id: 'q-1', questions }));
      expect(result).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: [{ question: 'Which option?', header: 'Options', options }],
      });
    });

    it('drops a question whose options exceed the maximum and keeps the earlier ones', () => {
      const overLimitOptions = Array.from(
        { length: SESSION_QUESTION_MAX_OPTIONS + 1 },
        (_, index) => ({ label: `Option ${index}`, description: `Runs option ${index}` })
      );
      const questions = [
        question,
        { question: 'Which option?', header: 'Options', options: overLimitOptions },
      ];
      const result = normalize(createRaw('question.asked', { id: 'q-1', questions }));
      expect(result).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: [question],
      });
    });

    it('treats an over-limit first question as unreadable', () => {
      const overLimitOptions = Array.from(
        { length: SESSION_QUESTION_MAX_OPTIONS + 1 },
        (_, index) => ({ label: `Option ${index}`, description: `Runs option ${index}` })
      );
      const questions = [
        { question: 'Which option?', header: 'Options', options: overLimitOptions },
        question,
      ];
      const result = normalize(createRaw('question.asked', { id: 'q-1', questions }));
      expect(result).toEqual({ type: 'question.unreadable', requestId: 'q-1' });
    });

    it('treats an over-limit question list as unreadable', () => {
      const questions = Array.from({ length: SESSION_QUESTION_MAX_QUESTIONS + 1 }, () => ({
        question: 'Continue?',
        header: 'Continue',
        options: [{ label: 'Yes', description: 'Continue' }],
      }));
      const result = normalize(createRaw('question.asked', { id: 'q-1', questions }));
      expect(result).toEqual({ type: 'question.unreadable', requestId: 'q-1' });
    });

    it('returns an unreadable notice when questions is absent', () => {
      const result = normalize(createRaw('question.asked', { id: 'q-1' }));
      expect(result).toEqual({ type: 'question.unreadable', requestId: 'q-1' });
    });

    it('returns null when id is missing', () => {
      expect(normalize(createRaw('question.asked', { tool: { callID: 'c-1' } }))).toBeNull();
    });

    it('returns null when id is empty even with a readable list', () => {
      expect(normalize(createRaw('question.asked', { id: '', questions: [question] }))).toBeNull();
      expect(normalize(createRaw('question.asked', { id: '', questions: [] }))).toBeNull();
    });

    it('returns null when id is not a string', () => {
      expect(normalize(createRaw('question.asked', { id: 42 }))).toBeNull();
    });
  });

  describe('question.replied', () => {
    it('extracts requestId from requestID field', () => {
      const result = normalize(createRaw('question.replied', { requestID: 'req-1' }));
      expect(result).toEqual({ type: 'question.replied', requestId: 'req-1' });
    });

    it('returns null when requestID is missing', () => {
      expect(normalize(createRaw('question.replied', {}))).toBeNull();
    });

    it('returns null when requestID is not a string', () => {
      expect(normalize(createRaw('question.replied', { requestID: 42 }))).toBeNull();
    });
  });

  describe('question.rejected', () => {
    it('extracts requestId from requestID field', () => {
      const result = normalize(createRaw('question.rejected', { requestID: 'req-2' }));
      expect(result).toEqual({ type: 'question.rejected', requestId: 'req-2' });
    });

    it('returns null when requestID is missing', () => {
      expect(normalize(createRaw('question.rejected', {}))).toBeNull();
    });

    it('returns null when requestID is not a string', () => {
      expect(normalize(createRaw('question.rejected', { requestID: 123 }))).toBeNull();
    });
  });

  describe('permission.asked', () => {
    it('normalizes permission.asked with all fields', () => {
      const data = {
        id: 'perm-1',
        permission: 'bash',
        patterns: ['**/*'],
        metadata: { command: 'ls -la' },
        always: ['bash:**/*'],
        tool: { messageID: 'msg-1', callID: 'call-1' },
      };
      const result = normalize(createKilocode('permission.asked', data));
      expect(result).toEqual({
        type: 'permission.asked',
        requestId: 'perm-1',
        permission: 'bash',
        patterns: ['**/*'],
        metadata: { command: 'ls -la' },
        always: ['bash:**/*'],
      });
    });

    it('reports a permission.asked whose scope fields are not the declared shapes', () => {
      const malformed: Array<Record<string, unknown>> = [
        { patterns: 'src/**' },
        { patterns: [1] },
        { metadata: ['command'] },
        { metadata: null },
        { always: 'bash' },
      ];

      for (const scope of malformed) {
        const data = { id: 'perm-2', permission: 'write', ...scope };
        const result = normalize(createRaw('permission.asked', data));
        expect(result).toEqual({ type: 'permission.unreadable', requestId: 'perm-2' });
      }
    });

    it('reports a permission.asked that omits a scope field', () => {
      const complete: Record<string, unknown> = {
        id: 'perm-2',
        permission: 'write',
        patterns: ['**/*'],
        metadata: {},
        always: [],
      };

      for (const field of ['patterns', 'metadata', 'always']) {
        const { [field]: _omitted, ...data } = complete;
        expect(normalize(createRaw('permission.asked', data))).toEqual({
          type: 'permission.unreadable',
          requestId: 'perm-2',
        });
      }
    });

    it('reports a malformed scope without the permission name', () => {
      const data = { id: 'perm-4', patterns: ['**/*'], metadata: {}, always: [] };
      expect(normalize(createRaw('permission.asked', data))).toEqual({
        type: 'permission.unreadable',
        requestId: 'perm-4',
      });
    });

    it('skips permission.asked without id', () => {
      const data = { permission: 'bash', patterns: ['**/*'] };
      expect(normalize(createRaw('permission.asked', data))).toBeNull();
    });

    it('normalizes permission.asked with empty patterns/always/metadata', () => {
      const data = {
        id: 'perm-3',
        permission: 'read',
        patterns: [],
        metadata: {},
        always: [],
      };
      const result = normalize(createRaw('permission.asked', data));
      expect(result).toEqual({
        type: 'permission.asked',
        requestId: 'perm-3',
        permission: 'read',
        patterns: [],
        metadata: {},
        always: [],
      });
    });
  });

  describe('permission.replied', () => {
    it('normalizes permission.replied', () => {
      const result = normalize(createRaw('permission.replied', { requestID: 'perm-1' }));
      expect(result).toEqual({
        type: 'permission.replied',
        requestId: 'perm-1',
      });
    });

    it('skips permission.replied without requestID', () => {
      expect(normalize(createRaw('permission.replied', {}))).toBeNull();
    });
  });

  describe('suggestion.shown', () => {
    it('normalizes suggestion.shown with all fields', () => {
      const data = {
        id: 'sug-1',
        sessionID: 'ses-1',
        text: 'Would you like to run a code review?',
        actions: [
          {
            label: 'Review uncommitted',
            description: 'Run /local-review-uncommitted',
            prompt: '/local-review-uncommitted',
          },
          { label: 'Review branch', prompt: '/local-review' },
        ],
        tool: { messageID: 'msg-1', callID: 'call-1' },
      };
      const result = normalize(createKilocode('suggestion.shown', data));
      expect(result).toEqual({
        type: 'suggestion.shown',
        requestId: 'sug-1',
        text: 'Would you like to run a code review?',
        actions: [
          {
            label: 'Review uncommitted',
            description: 'Run /local-review-uncommitted',
            prompt: '/local-review-uncommitted',
          },
          { label: 'Review branch', prompt: '/local-review' },
        ],
        callId: 'call-1',
      });
    });

    it('defaults actions to empty array when missing', () => {
      const data = { id: 'sug-2', text: 'Any follow-up?' };
      const result = normalize(createRaw('suggestion.shown', data));
      expect(result).toEqual({
        type: 'suggestion.shown',
        requestId: 'sug-2',
        text: 'Any follow-up?',
        actions: [],
        callId: undefined,
      });
    });

    it('keeps every action exactly at the maximum', () => {
      const actions = Array.from({ length: SESSION_SUGGESTION_MAX_ACTIONS }, (_, index) => ({
        label: `Action ${index}`,
        description: `Runs action ${index}`,
        prompt: `/action-${index}`,
      }));
      const data = { id: 'sug-4', text: 'Pick an action', actions };
      const result = normalize(createRaw('suggestion.shown', data));
      expect(result).toEqual({
        type: 'suggestion.shown',
        requestId: 'sug-4',
        text: 'Pick an action',
        actions,
        callId: undefined,
      });
    });

    it('drops the over-limit action list but keeps the suggestion text', () => {
      const actions = Array.from({ length: SESSION_SUGGESTION_MAX_ACTIONS + 1 }, (_, index) => ({
        label: `Action ${index}`,
        prompt: `/action-${index}`,
      }));
      const data = { id: 'sug-5', text: 'Pick an action', actions };
      const result = normalize(createRaw('suggestion.shown', data));
      expect(result).toEqual({
        type: 'suggestion.shown',
        requestId: 'sug-5',
        text: 'Pick an action',
        actions: [],
        callId: undefined,
      });
    });

    it('drops an action whose prompt exceeds the string maximum', () => {
      const data = {
        id: 'sug-6',
        text: 'Pick an action',
        actions: [
          { label: 'Review', prompt: 'x'.repeat(SESSION_INTERACTION_MAX_STRING_LENGTH + 1) },
        ],
      };
      const result = normalize(createRaw('suggestion.shown', data));
      expect(result).toEqual({
        type: 'suggestion.shown',
        requestId: 'sug-6',
        text: 'Pick an action',
        actions: [],
        callId: undefined,
      });
    });

    it('keeps an action string exactly at the maximum', () => {
      const atLimit = 'x'.repeat(SESSION_INTERACTION_MAX_STRING_LENGTH);
      const action = { label: atLimit, description: atLimit, prompt: atLimit };
      const data = { id: 'sug-7', text: 'Pick an action', actions: [action] };
      const result = normalize(createRaw('suggestion.shown', data));
      expect(result).toEqual({
        type: 'suggestion.shown',
        requestId: 'sug-7',
        text: 'Pick an action',
        actions: [action],
        callId: undefined,
      });
    });

    it('returns null when id is missing', () => {
      expect(normalize(createRaw('suggestion.shown', { text: 'hi', actions: [] }))).toBeNull();
    });

    it('returns null when text is missing', () => {
      expect(normalize(createRaw('suggestion.shown', { id: 'sug-3', actions: [] }))).toBeNull();
    });
  });

  describe('suggestion.accepted', () => {
    it('normalizes suggestion.accepted with action', () => {
      const data = {
        requestID: 'sug-1',
        index: 0,
        action: { label: 'Review', prompt: '/local-review' },
      };
      const result = normalize(createRaw('suggestion.accepted', data));
      expect(result).toEqual({
        type: 'suggestion.accepted',
        requestId: 'sug-1',
        index: 0,
        action: { label: 'Review', prompt: '/local-review' },
      });
    });

    it('normalizes suggestion.accepted without action', () => {
      const data = { requestID: 'sug-2', index: 1 };
      const result = normalize(createRaw('suggestion.accepted', data));
      expect(result).toEqual({
        type: 'suggestion.accepted',
        requestId: 'sug-2',
        index: 1,
        action: undefined,
      });
    });

    it('keeps the accepted event when the echoed action exceeds the string maximum', () => {
      const data = {
        requestID: 'sug-3',
        index: 0,
        action: { label: 'Review', prompt: 'x'.repeat(SESSION_INTERACTION_MAX_STRING_LENGTH + 1) },
      };
      const result = normalize(createRaw('suggestion.accepted', data));
      expect(result).toEqual({
        type: 'suggestion.accepted',
        requestId: 'sug-3',
        index: 0,
        action: undefined,
      });
    });

    it('returns null when requestID is missing', () => {
      expect(normalize(createRaw('suggestion.accepted', { index: 0 }))).toBeNull();
    });

    it('returns null when index is not a number', () => {
      expect(
        normalize(createRaw('suggestion.accepted', { requestID: 'sug-1', index: 'zero' }))
      ).toBeNull();
    });
  });

  describe('suggestion.dismissed', () => {
    it('normalizes suggestion.dismissed', () => {
      const result = normalize(createRaw('suggestion.dismissed', { requestID: 'sug-1' }));
      expect(result).toEqual({
        type: 'suggestion.dismissed',
        requestId: 'sug-1',
      });
    });

    it('returns null when requestID is missing', () => {
      expect(normalize(createRaw('suggestion.dismissed', {}))).toBeNull();
    });
  });

  describe('complete → stopped(complete)', () => {
    it('maps to stopped with reason complete and branch', () => {
      const result = normalize(createRaw('complete', { currentBranch: 'main' }));
      expect(result).toEqual({
        type: 'stopped',
        reason: 'complete',
        branch: 'main',
      });
    });

    it('has branch undefined when currentBranch is absent', () => {
      const result = normalize(createRaw('complete', {}));
      expect(result).toEqual({
        type: 'stopped',
        reason: 'complete',
        branch: undefined,
      });
    });

    it('has branch undefined when currentBranch is not a string', () => {
      const result = normalize(createRaw('complete', { currentBranch: 42 }));
      expect(result).toEqual({
        type: 'stopped',
        reason: 'complete',
        branch: undefined,
      });
    });
  });

  describe('interrupted → stopped(interrupted)', () => {
    it('maps to stopped with reason interrupted', () => {
      const result = normalize(createRaw('interrupted', {}));
      expect(result).toEqual({ type: 'stopped', reason: 'interrupted' });
    });

    it('maps even with extra data present', () => {
      const result = normalize(createRaw('interrupted', { extra: 'ignored' }));
      expect(result).toEqual({ type: 'stopped', reason: 'interrupted' });
    });
  });

  describe('wrapper_disconnected → stopped(disconnected)', () => {
    it('maps to stopped with reason disconnected', () => {
      const result = normalize(createRaw('wrapper_disconnected', {}));
      expect(result).toEqual({ type: 'stopped', reason: 'disconnected' });
    });
  });

  describe('error → stopped(error) or warning', () => {
    it('maps fatal error to stopped with reason error', () => {
      const result = normalize(createRaw('error', { fatal: true }));
      expect(result).toEqual({ type: 'stopped', reason: 'error' });
    });

    it('maps non-fatal error to warning', () => {
      const result = normalize(createRaw('error', { fatal: false }));
      expect(result).toEqual({ type: 'warning' });
    });

    it('maps error with absent fatal to warning', () => {
      const result = normalize(createRaw('error', {}));
      expect(result).toEqual({ type: 'warning' });
    });

    it('maps error with non-boolean fatal to warning', () => {
      const result = normalize(createRaw('error', { fatal: 'yes' }));
      expect(result).toEqual({ type: 'warning' });
    });
  });

  describe('preparing', () => {
    it('normalizes valid preparing event', () => {
      const result = normalize(
        createRaw('preparing', {
          step: 'cloning',
          message: 'Cloning repository...',
        })
      );
      expect(result).toEqual({
        type: 'preparing',
        step: 'cloning',
        message: 'Cloning repository...',
      });
    });

    it('normalizes preparing event with step=ready', () => {
      const result = normalize(
        createRaw('preparing', { step: 'ready', message: 'Environment ready' })
      );
      expect(result).toEqual({
        type: 'preparing',
        step: 'ready',
        message: 'Environment ready',
      });
    });

    it('carries v2 attempt_started events through', () => {
      const result = normalize(
        createRaw('preparing', {
          step: 'workspace_setup',
          message: 'Preparing environment',
          version: 2,
          attemptId: 'attempt-1',
          triggerMessageId: 'msg-1',
          revision: 1,
          timestamp: 1000,
          action: 'attempt_started',
        })
      );
      expect(result).toMatchObject({
        type: 'preparing',
        version: 2,
        attemptId: 'attempt-1',
        action: 'attempt_started',
      });
    });

    it('carries the owning phase of a v2 setup command through', () => {
      const result = normalize(
        createRaw('preparing', {
          step: 'setup_commands',
          message: 'Installing dependencies',
          version: 2,
          attemptId: 'attempt-1',
          triggerMessageId: 'msg-1',
          revision: 3,
          timestamp: 1000,
          action: 'step_started',
          stepId: 'command:install',
          parentStepId: 'phase:setup_commands:2',
          kind: 'setup_command',
          label: 'Install dependencies',
        })
      );
      expect(result).toMatchObject({
        type: 'preparing',
        action: 'step_started',
        stepId: 'command:install',
        parentStepId: 'phase:setup_commands:2',
      });
    });

    it.each([
      { startedRevision: 2, parentStepId: 'phase:setup_commands:2' },
      { snapshotCapturedAt: 1_790_000_000_000 },
      {},
    ])('preserves optional preparation snapshot metadata %j', metadata => {
      const stepSnapshot = {
        id: 'command:install',
        key: 'setup_commands',
        kind: 'setup_command',
        label: 'Install dependencies',
        status: 'completed',
        startedAt: 1000,
        completedAt: 2000,
        revision: 5,
        ...metadata,
      };
      const result = normalize(
        createRaw('preparing', {
          step: 'setup_commands',
          message: 'Preparation snapshot',
          version: 2,
          attemptId: 'attempt-1',
          triggerMessageId: 'msg-1',
          revision: 5,
          timestamp: 2000,
          action: 'step_snapshot',
          stepId: stepSnapshot.id,
          stepSnapshot,
        })
      );
      expect(result).toMatchObject({ type: 'preparing', action: 'step_snapshot', stepSnapshot });
      if (result?.type !== 'preparing') throw new Error('Expected preparing event');
      expect(result.stepSnapshot).toEqual(stepSnapshot);
    });

    it.each([0, 1_790_000_000_000, 8_640_000_000_000_000, undefined])(
      'preserves optional live snapshot capture time %j',
      snapshotCapturedAt => {
        const result = normalize(
          createRaw('preparing', {
            step: 'environment_snapshot',
            message: 'Using environment snapshot',
            version: 2,
            attemptId: 'attempt-1',
            triggerMessageId: 'msg-1',
            revision: 3,
            timestamp: 2000,
            action: 'step_progress',
            stepId: 'phase:environment_snapshot',
            detail: 'Using environment snapshot',
            ...(snapshotCapturedAt === undefined ? {} : { snapshotCapturedAt }),
          })
        );
        expect(result).toMatchObject({ type: 'preparing', action: 'step_progress' });
        if (snapshotCapturedAt === undefined)
          expect(result).not.toHaveProperty('snapshotCapturedAt');
        else expect(result).toHaveProperty('snapshotCapturedAt', snapshotCapturedAt);
      }
    );

    it.each([-1, 0.5, Infinity, NaN, 8_640_000_000_000_001, '2026-10-24'])(
      'rejects invalid capture time %j',
      snapshotCapturedAt => {
        expect(
          preparingDataSchema.safeParse({
            step: 'environment_snapshot',
            message: 'Snapshot',
            snapshotCapturedAt,
          }).success
        ).toBe(false);
      }
    );

    it('returns null when step is missing', () => {
      expect(normalize(createRaw('preparing', { message: 'Cloning repository...' }))).toBeNull();
    });

    it('returns null when message is missing', () => {
      expect(normalize(createRaw('preparing', { step: 'cloning' }))).toBeNull();
    });

    it('returns null when step is not a string', () => {
      expect(normalize(createRaw('preparing', { step: 42, message: 'Cloning...' }))).toBeNull();
    });

    it('returns null when a step_output delta exceeds the wire limit', () => {
      const result = normalize(
        createRaw('preparing', {
          step: 'setup_commands',
          message: 'Installing dependencies',
          version: 2,
          attemptId: 'attempt-1',
          triggerMessageId: 'msg-1',
          revision: 6,
          timestamp: 1000,
          action: 'step_output',
          stepId: 'command:install',
          output: 'x'.repeat(PREPARATION_OUTPUT_MAX_LENGTH + 1),
        })
      );
      expect(result).toBeNull();
    });

    const snapshotEvent = (outputTail: string) =>
      createRaw('preparing', {
        step: 'setup_commands',
        message: 'Preparation snapshot',
        version: 2,
        attemptId: 'attempt-1',
        triggerMessageId: 'msg-1',
        revision: 5,
        timestamp: 2000,
        action: 'step_snapshot',
        stepId: 'command:install',
        stepSnapshot: {
          id: 'command:install',
          key: 'setup_commands',
          kind: 'setup_command',
          label: 'Install dependencies',
          status: 'running',
          startedAt: 1000,
          revision: 5,
          outputTail,
        },
      });

    it('returns null when a step snapshot tail exceeds the wire limit', () => {
      expect(normalize(snapshotEvent('x'.repeat(PREPARATION_OUTPUT_MAX_LENGTH + 1)))).toBeNull();
    });

    it('accepts a step snapshot tail within the byte budget', () => {
      const outputTail = 'é'.repeat(65_536 / 2);
      expect(Buffer.byteLength(outputTail)).toBe(PREPARATION_OUTPUT_TAIL_MAX_BYTES);
      expect(normalize(snapshotEvent(outputTail))).toMatchObject({
        type: 'preparing',
        action: 'step_snapshot',
        stepSnapshot: { outputTail },
      });
    });

    it('returns null when a step snapshot tail exceeds the byte budget', () => {
      const outputTail = 'é'.repeat(65_536 / 2 + 1);
      expect(outputTail.length).toBeLessThan(65_536);
      expect(normalize(snapshotEvent(outputTail))).toBeNull();
    });

    it('accepts the maximum snapshot capture timestamp and rejects larger values', () => {
      const base = {
        step: 'environment_snapshot',
        message: 'Using environment snapshot',
      };
      expect(
        preparingDataSchema.safeParse({
          ...base,
          snapshotCapturedAt: 8_640_000_000_000_000,
        }).success
      ).toBe(true);
      expect(
        preparingDataSchema.safeParse({
          ...base,
          snapshotCapturedAt: PREPARATION_SNAPSHOT_TIMESTAMP_MAX + 1,
        }).success
      ).toBe(false);
    });

    it('is classified as a ServiceEvent, not a ChatEvent', () => {
      const result = normalize(
        createRaw('preparing', {
          step: 'cloning',
          message: 'Cloning repository...',
        })
      );
      expect(result).not.toBeNull();
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('autocommit_started', () => {
    it('normalizes with messageId and message', () => {
      const result = normalize(
        createRaw('autocommit_started', {
          messageId: 'msg-1',
          message: 'Committing...',
        })
      );
      expect(result).toEqual({
        type: 'autocommit_started',
        messageId: 'msg-1',
        message: 'Committing...',
      });
    });

    it('has message undefined when not provided', () => {
      const result = normalize(createRaw('autocommit_started', { messageId: 'msg-1' }));
      expect(result).toEqual({
        type: 'autocommit_started',
        messageId: 'msg-1',
        message: undefined,
      });
    });

    it('returns null when messageId is missing', () => {
      expect(normalize(createRaw('autocommit_started', {}))).toBeNull();
    });

    it('returns null when messageId is not a string', () => {
      expect(normalize(createRaw('autocommit_started', { messageId: 42 }))).toBeNull();
    });
  });

  describe('autocommit_completed', () => {
    it('preserves the repository on commit events', () => {
      expect(
        normalize(
          createRaw('autocommit_completed', {
            messageId: 'msg-1',
            success: true,
            repository: 'acme/web',
          })
        )
      ).toMatchObject({ repository: 'acme/web' });
    });
    it('normalizes with all fields', () => {
      const data = {
        messageId: 'msg-1',
        success: true,
        message: 'Done',
        skipped: false,
        commitHash: 'a'.repeat(40),
        commitMessage: 'feat: add feature',
        userMessageId: 'user-msg-1',
        committedAt: '2026-09-01T12:00:00+02:00',
        pushStatus: 'pushed',
        commitMessageTruncated: true,
      };
      const result = normalize(createRaw('autocommit_completed', data));
      expect(result).toEqual({
        type: 'autocommit_completed',
        messageId: 'msg-1',
        success: true,
        message: 'Done',
        skipped: false,
        commitHash: 'a'.repeat(40),
        commitMessage: 'feat: add feature',
        userMessageId: 'user-msg-1',
        committedAt: '2026-09-01T12:00:00+02:00',
        pushStatus: 'pushed',
        commitMessageTruncated: true,
        timestamp: expect.any(String),
      });
    });

    it('includes skipped=true', () => {
      const data = { messageId: 'msg-1', success: false, skipped: true };
      const result = normalize(createRaw('autocommit_completed', data));
      expect(result).toEqual(
        expect.objectContaining({
          type: 'autocommit_completed',
          messageId: 'msg-1',
          success: false,
          skipped: true,
        })
      );
    });

    it('defaults success to false when not exactly true', () => {
      const data = { messageId: 'msg-1', success: 'yes' };
      const result = normalize(createRaw('autocommit_completed', data));
      expect(result).toEqual(
        expect.objectContaining({
          type: 'autocommit_completed',
          messageId: 'msg-1',
          success: false,
        })
      );
    });

    it('has optional fields undefined when absent', () => {
      const data = { messageId: 'msg-1', success: true };
      const result = normalize(createRaw('autocommit_completed', data));
      expect(result).toEqual({
        type: 'autocommit_completed',
        messageId: 'msg-1',
        success: true,
        message: undefined,
        skipped: undefined,
        commitHash: undefined,
        commitMessage: undefined,
      });
    });

    it('drops a commit field that cannot be stored and keeps the completion', () => {
      const data = {
        messageId: 'msg-1',
        success: true,
        message: 'Done',
        commitHash: 'abc123',
        commitMessage: 'feat: add feature',
      };
      const result = normalize(createRaw('autocommit_completed', data));

      expect(result).toEqual(
        expect.objectContaining({
          type: 'autocommit_completed',
          messageId: 'msg-1',
          success: true,
          message: 'Done',
          commitHash: undefined,
          commitMessage: 'feat: add feature',
        })
      );
    });

    it('reads an explicit false truncation flag as absent', () => {
      const data = {
        messageId: 'msg-1',
        success: true,
        commitHash: 'a'.repeat(40),
        commitMessage: 'feat: add feature',
        commitMessageTruncated: false,
      };
      const result = normalize(createRaw('autocommit_completed', data));

      expect(result).toEqual(
        expect.objectContaining({
          type: 'autocommit_completed',
          commitHash: 'a'.repeat(40),
          commitMessageTruncated: undefined,
        })
      );
    });

    it('returns null when messageId is missing', () => {
      expect(normalize(createRaw('autocommit_completed', { success: true }))).toBeNull();
    });

    it('returns null when messageId is not a string', () => {
      expect(
        normalize(createRaw('autocommit_completed', { messageId: 42, success: true }))
      ).toBeNull();
    });
  });

  describe('cloud.status', () => {
    it('normalizes preparing with step and message', () => {
      const result = normalize(
        createRaw('cloud.status', {
          cloudStatus: {
            type: 'preparing',
            step: 'cloning',
            message: 'Cloning repo...',
          },
        })
      );
      expect(result).toEqual({
        type: 'cloud.status',
        cloudStatus: {
          type: 'preparing',
          step: 'cloning',
          message: 'Cloning repo...',
        },
      });
      expect(isChatEvent(result!)).toBe(false);
    });

    it('normalizes preparing without step and message', () => {
      const result = normalize(
        createRaw('cloud.status', {
          cloudStatus: { type: 'preparing' },
        })
      );
      expect(result).toEqual({
        type: 'cloud.status',
        cloudStatus: { type: 'preparing' },
      });
    });

    it('normalizes ready', () => {
      const result = normalize(
        createRaw('cloud.status', {
          cloudStatus: { type: 'ready' },
        })
      );
      expect(result).toEqual({
        type: 'cloud.status',
        cloudStatus: { type: 'ready' },
      });
    });

    it('normalizes finalizing with step and message', () => {
      const result = normalize(
        createRaw('cloud.status', {
          cloudStatus: {
            type: 'finalizing',
            step: 'committing',
            message: 'Committing changes...',
          },
        })
      );
      expect(result).toEqual({
        type: 'cloud.status',
        cloudStatus: {
          type: 'finalizing',
          step: 'committing',
          message: 'Committing changes...',
        },
      });
    });

    it('normalizes error with message', () => {
      const result = normalize(
        createRaw('cloud.status', {
          cloudStatus: { type: 'error', message: 'Sandbox setup failed' },
        })
      );
      expect(result).toEqual({
        type: 'cloud.status',
        cloudStatus: { type: 'error', message: 'Sandbox setup failed' },
      });
    });

    it('returns null when cloudStatus is missing', () => {
      expect(normalize(createRaw('cloud.status', {}))).toBeNull();
    });

    it('returns null when cloudStatus.type is missing', () => {
      expect(normalize(createRaw('cloud.status', { cloudStatus: {} }))).toBeNull();
    });

    it('returns null when cloudStatus.type is unknown', () => {
      expect(normalize(createRaw('cloud.status', { cloudStatus: { type: 'unknown' } }))).toBeNull();
    });

    it('returns null when error cloudStatus is missing message', () => {
      expect(normalize(createRaw('cloud.status', { cloudStatus: { type: 'error' } }))).toBeNull();
    });

    it('is not a chat event', () => {
      const result = normalize(
        createRaw('cloud.status', {
          cloudStatus: { type: 'ready' },
        })
      );
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('cloud.hosted.status', () => {
    it('normalizes the hosted storage state for its session', () => {
      const result = normalize(
        createRaw('cloud.hosted.status', {
          cloudSessionId: 'workspace_1',
          hostedStorageLimit: true,
        })
      );
      expect(result).toEqual({
        type: 'cloud.hosted.status',
        cloudSessionId: 'workspace_1',
        hostedStorageLimit: true,
      });
      expect(isChatEvent(result!)).toBe(false);
    });

    it('returns null without a session or a boolean state', () => {
      expect(normalize(createRaw('cloud.hosted.status', { hostedStorageLimit: true }))).toBeNull();
      expect(
        normalize(
          createRaw('cloud.hosted.status', {
            cloudSessionId: 'workspace_1',
            hostedStorageLimit: 'yes',
          })
        )
      ).toBeNull();
    });
  });

  describe('cloud.worktree.changes.ready', () => {
    it('normalizes an execution-independent service event with the Cloud envelope identity', () => {
      const result = normalize({
        eventId: 1,
        sessionId: 'agent-1',
        streamEventType: 'cloud.worktree.changes.ready',
        timestamp: '2026-09-02T00:00:00.000Z',
        data: { revision: 4 },
      });
      expect(result).toEqual({
        type: 'worktree.changes.ready',
        cloudSessionId: 'agent-1',
        revision: 4,
      });
      if (!result) throw new Error('Expected worktree changes event');
      expect(isChatEvent(result)).toBe(false);
    });

    it.each([
      {},
      { revision: 0 },
      { revision: '1' },
      { revision: NaN },
      { revision: 1, extra: true },
    ])('rejects invalid data %p', data =>
      expect(normalize(createRaw('cloud.worktree.changes.ready', data))).toBeNull()
    );

    it.each(['cloud.worktree.changes.ready', 'worktree.changes.ready'])(
      'does not accept %s as a Kilo event',
      type => {
        expect(normalize(createKilocode(type, { revision: 1 }))).toBeNull();
        expect(normalizeCliEvent(type, { revision: 1 })).toBeNull();
      }
    );
  });

  describe('cloud.workspace.artifacts.changed', () => {
    it('normalizes an execution-independent service event with the Cloud envelope identity', () => {
      const result = normalize({
        eventId: 1,
        sessionId: 'agent-1',
        streamEventType: 'cloud.workspace.artifacts.changed',
        timestamp: '2026-09-02T00:00:00.000Z',
        data: { revision: 4 },
      });
      expect(result).toEqual({
        type: 'workspace.artifacts.changed',
        cloudSessionId: 'agent-1',
        revision: 4,
      });
      if (!result) throw new Error('Expected workspace artifacts event');
      expect(isChatEvent(result)).toBe(false);
    });

    it.each([
      {},
      { revision: 0 },
      { revision: '1' },
      { revision: NaN },
      { revision: 1, extra: true },
    ])('rejects invalid data %p', data =>
      expect(normalize(createRaw('cloud.workspace.artifacts.changed', data))).toBeNull()
    );

    it.each(['cloud.workspace.artifacts.changed', 'workspace.artifacts.changed'])(
      'does not accept %s as a Kilo event',
      type => {
        expect(normalize(createKilocode(type, { revision: 1 }))).toBeNull();
        expect(normalizeCliEvent(type, { revision: 1 })).toBeNull();
      }
    );
  });

  describe('connected', () => {
    it('preserves bounded ancillary bootstrap omissions beside the authoritative retry snapshot', () => {
      const sessionStatus = { type: 'retry', attempt: 2, message: 'Retrying', next: 42 };
      expect(
        normalize(createRaw('connected', { sessionStatus, ancillaryOmittedItemCount: 7 }))
      ).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        sessionStatus,
        ancillaryOmittedItemCount: 7,
      });
    });

    it.each([-1, '7', Infinity])(
      'ignores a malformed ancillary omission count %p',
      ancillaryOmittedItemCount => {
        expect(
          normalize(
            createRaw('connected', { sessionStatus: { type: 'busy' }, ancillaryOmittedItemCount })
          )
        ).toEqual({
          type: 'connected',
          cloudSessionId: 'ses-1',
          sessionStatus: { type: 'busy' },
        });
      }
    );

    it('uses only the Cloud envelope session ID for refresh routing', () => {
      expect(
        normalize(createRaw('connected', { cloudSessionId: 'agent-other' }, 'agent-1'))
      ).toEqual({
        type: 'connected',
        cloudSessionId: 'agent-1',
      });
      expect(normalizeCliEvent('connected', { cloudSessionId: 'agent-1' })).toEqual({
        type: 'connected',
      });
      expect(normalize(createKilocode('connected', {}, 'agent-1'))).toEqual({ type: 'connected' });
    });

    it.each(['active-message', null])(
      'retains authoritative active identity %p',
      activeMessageId => {
        expect(normalize(createRaw('connected', { activeMessageId }))).toEqual({
          type: 'connected',
          cloudSessionId: 'ses-1',
          activeMessageId,
        });
      }
    );

    it.each([42, false, { id: 'active-message' }])(
      'ignores malformed active identity %p',
      activeMessageId => {
        expect(
          normalize(
            createRaw('connected', {
              activeMessageId,
              sessionStatus: { type: 'busy' },
            })
          )
        ).toEqual({ type: 'connected', cloudSessionId: 'ses-1', sessionStatus: { type: 'busy' } });
      }
    );

    it('normalizes with sessionStatus only', () => {
      const result = normalize(
        createRaw('connected', {
          sessionStatus: { type: 'busy' },
        })
      );
      expect(result).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        sessionStatus: { type: 'busy' },
      });
    });

    it('normalizes with sessionStatus and cloudStatus', () => {
      const result = normalize(
        createRaw('connected', {
          sessionStatus: { type: 'idle' },
          cloudStatus: { type: 'ready' },
        })
      );
      expect(result).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        sessionStatus: { type: 'idle' },
        cloudStatus: { type: 'ready' },
      });
    });

    it('normalizes bare preparing cloudStatus without sessionStatus', () => {
      const result = normalize(
        createRaw('connected', {
          cloudStatus: { type: 'preparing' },
        })
      );
      expect(result).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        cloudStatus: { type: 'preparing' },
      });
    });

    it('normalizes with sessionStatus and cloudStatus', () => {
      const result = normalize(
        createRaw('connected', {
          sessionStatus: { type: 'busy' },
          cloudStatus: { type: 'preparing', step: 'cloning' },
          question: { requestId: 'req-1', callId: 'call-1' },
        })
      );
      expect(result).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        sessionStatus: { type: 'busy' },
        cloudStatus: { type: 'preparing', step: 'cloning' },
      });
    });

    it('normalizes without sessionStatus', () => {
      const result = normalize(createRaw('connected', {}));
      expect(result).toEqual({ type: 'connected', cloudSessionId: 'ses-1' });
      expect(result).not.toHaveProperty('sessionStatus');
    });

    it('ignores malformed sessionStatus', () => {
      const result = normalize(createRaw('connected', { sessionStatus: 'busy' }));
      expect(result).toEqual({ type: 'connected', cloudSessionId: 'ses-1' });
      expect(result).not.toHaveProperty('sessionStatus');
    });

    it('keeps a permission sessionStatus instead of discarding it', () => {
      const result = normalize(createRaw('connected', { sessionStatus: { type: 'permission' } }));
      expect(result).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        sessionStatus: { type: 'permission' },
      });
    });

    it('ignores invalid cloudStatus', () => {
      const result = normalize(
        createRaw('connected', {
          sessionStatus: { type: 'idle' },
          cloudStatus: { type: 'invalid' },
        })
      );
      expect(result).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        sessionStatus: { type: 'idle' },
      });
    });

    it('strips unknown fields like question from connected event', () => {
      const result = normalize(
        createRaw('connected', {
          sessionStatus: { type: 'idle' },
          question: { noRequestId: true },
        })
      );
      expect(result).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        sessionStatus: { type: 'idle' },
      });
      expect(result).not.toHaveProperty('question');
    });

    it('strips unknown fields like permission from connected event', () => {
      const result = normalize(
        createRaw('connected', {
          sessionStatus: { type: 'busy' },
          permission: {
            requestId: 'perm-1',
            callId: 'call-1',
            permission: 'bash',
            patterns: ['**/*'],
            metadata: { command: 'ls' },
            always: [],
          },
        })
      );
      expect(result).toEqual({
        type: 'connected',
        cloudSessionId: 'ses-1',
        sessionStatus: { type: 'busy' },
      });
      expect(result).not.toHaveProperty('permission');
    });

    it('is not a chat event', () => {
      const result = normalize(
        createRaw('connected', {
          sessionStatus: { type: 'idle' },
        })
      );
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('commands.available', () => {
    it('normalizes a populated catalog', () => {
      const result = normalize(
        createRaw('commands.available', {
          commands: [
            { name: 'review', description: 'Review the diff', hints: [] },
            { name: 'init', hints: ['$ARGUMENTS'], source: 'command' },
          ],
        })
      );
      expect(result).toEqual({
        type: 'commands.available',
        commands: [
          { name: 'review', description: 'Review the diff', hints: [] },
          { name: 'init', hints: ['$ARGUMENTS'], source: 'command' },
        ],
      });
    });

    it('normalizes an empty catalog', () => {
      const result = normalize(createRaw('commands.available', { commands: [] }));
      expect(result).toEqual({ type: 'commands.available', commands: [] });
    });

    it('carries the bound status so a bounded catalog is not silent', () => {
      const result = normalize(
        createRaw('commands.available', {
          commands: [{ name: 'review', hints: [] }],
          catalogStatus: { dropped: 7, overLimit: false },
        })
      );
      expect(result).toEqual({
        type: 'commands.available',
        commands: [{ name: 'review', hints: [] }],
        catalogStatus: { dropped: 7, overLimit: false },
      });
    });

    it('keeps the catalog when the bound status is malformed', () => {
      const result = normalize(
        createRaw('commands.available', {
          commands: [{ name: 'review', hints: [] }],
          catalogStatus: { dropped: 'many', overLimit: false },
        })
      );
      expect(result).toEqual({
        type: 'commands.available',
        commands: [{ name: 'review', hints: [] }],
      });
    });

    it('returns null when commands array is missing', () => {
      expect(normalize(createRaw('commands.available', {}))).toBeNull();
    });

    it('accepts a catalog exactly at the command and hint limits', () => {
      const commands = Array.from({ length: REMOTE_COMMAND_MAX_COMMANDS }, (_, index) => ({
        name: `command-${index}`,
        hints: Array.from({ length: REMOTE_COMMAND_MAX_HINTS }, (_, hint) => `hint-${hint}`),
      }));
      const result = normalize(createRaw('commands.available', { commands }));
      if (result?.type !== 'commands.available') throw new Error('Expected commands.available');
      expect(result.commands).toHaveLength(REMOTE_COMMAND_MAX_COMMANDS);
      expect(result.commands[0]?.hints).toHaveLength(REMOTE_COMMAND_MAX_HINTS);
    });

    it('returns null when the catalog exceeds the command limit', () => {
      const commands = Array.from({ length: REMOTE_COMMAND_MAX_COMMANDS + 1 }, (_, index) => ({
        name: `command-${index}`,
      }));
      expect(normalize(createRaw('commands.available', { commands }))).toBeNull();
    });

    it('returns null when a command exceeds the hint limit', () => {
      const hints = Array.from(
        { length: REMOTE_COMMAND_MAX_HINTS + 1 },
        (_, index) => `hint-${index}`
      );
      expect(
        normalize(createRaw('commands.available', { commands: [{ name: 'review', hints }] }))
      ).toBeNull();
    });

    it('accepts an over-limit catalog and preserves every command and status', () => {
      const commands = Array.from({ length: REMOTE_COMMAND_MAX_COMMANDS + 4 }, (_, index) => ({
        name: `skill-${index}`,
        source: 'skill',
        hints: Array.from({ length: REMOTE_COMMAND_MAX_HINTS + 1 }, (_, hint) => `hint-${hint}`),
      }));
      const catalogStatus = { dropped: 2, overLimit: true };

      const result = normalize(createRaw('commands.available', { commands, catalogStatus }));

      expect(result).toEqual({ type: 'commands.available', commands, catalogStatus });
    });

    it.each([
      ['commands', Array.from({ length: 4097 }, (_, index) => ({ name: `skill-${index}` }))],
      ['hints', [{ name: 'skill', hints: Array.from({ length: 257 }, () => 'hint') }]],
      ['characters', [{ name: 'skill', description: 'x'.repeat(4 * 1024 * 1024) }]],
    ])('rejects an over-limit catalog with too many %s', (_name, commands) => {
      const catalogStatus = { dropped: 0, overLimit: true };
      expect(normalize(createRaw('commands.available', { commands, catalogStatus }))).toBeNull();
    });

    it('still rejects an over-limit catalog whose catalogStatus is malformed', () => {
      const commands = Array.from({ length: REMOTE_COMMAND_MAX_COMMANDS + 1 }, (_, index) => ({
        name: `skill-${index}`,
        source: 'skill',
        hints: [],
      }));
      expect(
        normalize(
          createRaw('commands.available', {
            commands,
            catalogStatus: { dropped: 2, overLimit: 'yes' },
          })
        )
      ).toBeNull();
    });

    it('is not a chat event', () => {
      const result = normalize(createRaw('commands.available', { commands: [] }));
      expect(result).not.toBeNull();
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('cloud.message.queued', () => {
    it('normalizes with messageId, executionId, delivery', () => {
      const raw = createRaw('cloud.message.queued', {
        messageId: 'msg_1',
        executionId: 'exe_1',
        content: 'hi',
        delivery: 'queued',
      });
      const result = normalize(raw);
      expect(result).toEqual({
        type: 'cloud.message.queued',
        messageId: 'msg_1',
        executionId: 'exe_1',
        content: 'hi',
        createdAt: Date.parse(raw.timestamp),
      });
    });

    it('normalizes with only messageId', () => {
      const raw = createRaw('cloud.message.queued', { messageId: 'msg_2' });
      const result = normalize(raw);
      expect(result).toEqual({
        type: 'cloud.message.queued',
        messageId: 'msg_2',
        executionId: undefined,
        content: undefined,
        createdAt: Date.parse(raw.timestamp),
      });
    });

    it('uses the persisted envelope time, not a timestamp supplied in content', () => {
      const raw = createRaw('cloud.message.queued', { messageId: 'msg_1', createdAt: 999 });
      expect(normalize({ ...raw, timestamp: '2026-09-01T00:00:00.000Z' })).toMatchObject({
        createdAt: Date.parse('2026-09-01T00:00:00.000Z'),
      });
    });

    it('keeps an unreadable timestamp unconfirmed without dropping the queued event', () => {
      const raw = createRaw('cloud.message.queued', { messageId: 'msg_1', content: 'hi' });
      const event = normalize({ ...raw, timestamp: 'unreadable' });
      expect(event).toMatchObject({
        type: 'cloud.message.queued',
        messageId: 'msg_1',
        content: 'hi',
      });
      expect(event).not.toHaveProperty('createdAt');
    });

    it('returns null when messageId is missing', () => {
      expect(normalize(createRaw('cloud.message.queued', { executionId: 'exe_1' }))).toBeNull();
    });

    it('returns null when messageId is not a string', () => {
      expect(normalize(createRaw('cloud.message.queued', { messageId: 42 }))).toBeNull();
    });

    it('is classified as a ServiceEvent, not a ChatEvent', () => {
      const result = normalize(createRaw('cloud.message.queued', { messageId: 'msg_1' }));
      expect(result).not.toBeNull();
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('cloud.message.sent', () => {
    it('normalizes with messageId and executionId', () => {
      const result = normalize(
        createRaw('cloud.message.sent', {
          messageId: 'msg_1',
          executionId: 'exe_1',
          delivery: 'sent',
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.sent',
        messageId: 'msg_1',
        executionId: 'exe_1',
      });
    });

    it('normalizes with only messageId', () => {
      const result = normalize(createRaw('cloud.message.sent', { messageId: 'msg_2' }));
      expect(result).toEqual({
        type: 'cloud.message.sent',
        messageId: 'msg_2',
        executionId: undefined,
      });
    });

    it('returns null when messageId is missing', () => {
      expect(normalize(createRaw('cloud.message.sent', { executionId: 'exe_1' }))).toBeNull();
    });

    it('returns null when messageId is not a string', () => {
      expect(normalize(createRaw('cloud.message.sent', { messageId: 42 }))).toBeNull();
    });

    it('is classified as a ServiceEvent, not a ChatEvent', () => {
      const result = normalize(createRaw('cloud.message.sent', { messageId: 'msg_1' }));
      expect(result).not.toBeNull();
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('cloud.message.completed', () => {
    it('normalizes with messageId and executionId', () => {
      const result = normalize(
        createRaw('cloud.message.completed', {
          messageId: 'msg_1',
          executionId: 'exe_1',
          status: 'completed',
          delivery: 'sent',
          accepted: true,
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.completed',
        messageId: 'msg_1',
        executionId: 'exe_1',
      });
    });

    it('normalizes with only messageId', () => {
      const result = normalize(createRaw('cloud.message.completed', { messageId: 'msg_2' }));
      expect(result).toEqual({
        type: 'cloud.message.completed',
        messageId: 'msg_2',
        executionId: undefined,
      });
    });

    it('returns null when messageId is missing', () => {
      expect(normalize(createRaw('cloud.message.completed', { executionId: 'exe_1' }))).toBeNull();
    });

    it('is classified as a ServiceEvent, not a ChatEvent', () => {
      const result = normalize(createRaw('cloud.message.completed', { messageId: 'msg_1' }));
      expect(result).not.toBeNull();
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('cloud.message.failed', () => {
    it('retains valid billing details only for a billing-blocked message', () => {
      const billingFailure = {
        code: 'INSUFFICIENT_CREDITS',
        payer: { type: 'org', id: 'org-1' },
        retryable: true,
        remainingMicrodollars: 4_000_000,
        minimumRequiredMicrodollars: 5_000_000,
      };
      expect(
        normalize(
          createRaw('cloud.message.failed', {
            messageId: 'msg',
            reason: 'billing_blocked',
            billingFailure,
          })
        )
      ).toMatchObject({ billingFailure });
      const nonBilling = normalize(
        createRaw('cloud.message.failed', {
          messageId: 'msg',
          reason: 'connection_lost',
          billingFailure,
        })
      );
      expect(nonBilling).toMatchObject({ type: 'cloud.message.failed', messageId: 'msg' });
      expect(nonBilling).not.toHaveProperty('billingFailure');
      expect(
        normalize(
          createRaw('cloud.message.failed', {
            messageId: 'msg',
            reason: 'billing_blocked',
            billingFailure: { ...billingFailure, payer: {} },
          })
        )
      ).toMatchObject({ type: 'cloud.message.failed', messageId: 'msg' });
    });

    it('retains explicit non-acceptance without requiring delivery', () => {
      expect(
        normalize(createRaw('cloud.message.failed', { messageId: 'msg', accepted: false }))
      ).toMatchObject({
        type: 'cloud.message.failed',
        messageId: 'msg',
        accepted: false,
      });
    });

    it.each(['false', 0, null])('does not coerce malformed acceptance %p', accepted => {
      const result = normalize(createRaw('cloud.message.failed', { messageId: 'msg', accepted }));
      expect(result).toMatchObject({ type: 'cloud.message.failed', messageId: 'msg' });
      expect(result).not.toHaveProperty('accepted');
    });

    it.each([{ completionSource: null }, { attempts: 'three' }, { executionId: 42 }])(
      'keeps a live failure event when legacy scalars are malformed: %p',
      extra => {
        expect(
          normalize(createRaw('cloud.message.failed', { messageId: 'msg', ...extra }))
        ).toMatchObject({ type: 'cloud.message.failed', messageId: 'msg' });
      }
    );

    it('maps queued interrupted payload to reason=interrupted', () => {
      const result = normalize(
        createRaw('cloud.message.failed', {
          messageId: 'msg',
          executionId: 'exe',
          delivery: 'queued',
          reason: 'interrupted',
          error: 'Pending queued message interrupted by user',
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.failed',
        messageId: 'msg',
        executionId: 'exe',
        delivery: 'queued',
        error: 'Pending queued message interrupted by user',
        reason: 'interrupted',
        attempts: undefined,
      });
    });

    it('maps exhausted-retries payload to reason=exhausted with attempts', () => {
      const result = normalize(
        createRaw('cloud.message.failed', {
          messageId: 'msg',
          executionId: 'exe',
          delivery: 'queued',
          attempts: 5,
          error: 'flush failed',
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.failed',
        messageId: 'msg',
        executionId: 'exe',
        delivery: 'queued',
        error: 'flush failed',
        reason: 'exhausted',
        attempts: 5,
      });
    });

    it('maps execution failure to reason=execution', () => {
      const result = normalize(
        createRaw('cloud.message.failed', {
          messageId: 'msg',
          executionId: 'exe',
          delivery: 'sent',
          status: 'failed',
          accepted: true,
          error: 'boom',
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.failed',
        messageId: 'msg',
        executionId: 'exe',
        delivery: 'sent',
        accepted: true,
        error: 'boom',
        reason: 'execution',
        attempts: undefined,
      });
    });

    it('maps accepted-interrupted payload to reason=interrupted', () => {
      const result = normalize(
        createRaw('cloud.message.failed', {
          messageId: 'msg',
          executionId: 'exe',
          delivery: 'sent',
          status: 'interrupted',
          accepted: true,
          reason: 'interrupted',
          error: 'Execution was interrupted',
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.failed',
        messageId: 'msg',
        executionId: 'exe',
        delivery: 'sent',
        accepted: true,
        error: 'Execution was interrupted',
        reason: 'interrupted',
        attempts: undefined,
      });
    });

    it('uses attach_exhausted as the error when error is missing', () => {
      const result = normalize(
        createRaw('cloud.message.failed', {
          messageId: 'msg',
          delivery: 'sent',
          reason: 'attach_exhausted',
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.failed',
        messageId: 'msg',
        executionId: undefined,
        delivery: 'sent',
        error: 'attach_exhausted',
        reason: 'execution',
        attempts: undefined,
      });
    });

    it('defaults error for internal disconnect reasons when error is missing', () => {
      const result = normalize(
        createRaw('cloud.message.failed', {
          messageId: 'msg',
          delivery: 'sent',
          reason: 'control_disconnected',
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.failed',
        messageId: 'msg',
        executionId: undefined,
        delivery: 'sent',
        error: 'Message delivery failed',
        reason: 'execution',
        attempts: undefined,
      });
    });

    it('extracts error string from structured error object', () => {
      const result = normalize(
        createRaw('cloud.message.failed', {
          messageId: 'msg',
          delivery: 'queued',
          attempts: 5,
          error: { message: 'Underlying failure' },
        })
      );
      expect(result).toEqual({
        type: 'cloud.message.failed',
        messageId: 'msg',
        executionId: undefined,
        delivery: 'queued',
        error: 'Underlying failure',
        reason: 'exhausted',
        attempts: 5,
      });
    });

    it('returns null when messageId is missing', () => {
      expect(
        normalize(createRaw('cloud.message.failed', { executionId: 'exe', error: 'boom' }))
      ).toBeNull();
    });

    it('is classified as a ServiceEvent, not a ChatEvent', () => {
      const result = normalize(createRaw('cloud.message.failed', { messageId: 'msg', error: 'x' }));
      expect(result).not.toBeNull();
      expect(isChatEvent(result!)).toBe(false);
    });
  });

  describe('unknown events', () => {
    it('returns null for unknown event type', () => {
      expect(normalize(createRaw('some.unknown.event', { foo: 'bar' }))).toBeNull();
    });

    it('returns null for unknown kilocode-wrapped event type', () => {
      expect(normalize(createKilocode('totally.unknown', { x: 1 }))).toBeNull();
    });
  });
});

describe('normalizeCliEvent', () => {
  describe('chat events', () => {
    it('normalizes message.updated without envelope', () => {
      const info = {
        id: 'msg-1',
        sessionID: 'ses-1',
        role: 'assistant',
        time: { created: 1 },
      };
      expect(normalizeCliEvent('message.updated', { info })).toEqual({
        type: 'message.updated',
        info,
      });
    });

    it('returns null for a CLI message.updated whose assistant time is unreadable', () => {
      const info = { id: 'msg-1', sessionID: 'ses-1', role: 'assistant' };
      expect(normalizeCliEvent('message.updated', { info })).toBeNull();
    });

    it('normalizes message.part.updated without envelope', () => {
      const part = {
        id: 'p-1',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'text',
      };
      expect(normalizeCliEvent('message.part.updated', { part })).toEqual({
        type: 'message.part.updated',
        part,
      });
    });

    it('carries the event time for a CLI part update without envelope', () => {
      const part = {
        id: 'p-1',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'tool',
        state: { status: 'running' },
      };
      expect(normalizeCliEvent('message.part.updated', { part, time: 42 })).toEqual({
        type: 'message.part.updated',
        part,
        time: 42,
      });
    });

    it('normalizes message.part.delta without envelope', () => {
      const data = {
        sessionID: 'ses-1',
        messageID: 'msg-1',
        partID: 'p-1',
        field: 'text',
        delta: 'hello',
      };
      expect(normalizeCliEvent('message.part.delta', data)).toEqual({
        type: 'message.part.delta',
        sessionId: 'ses-1',
        messageId: 'msg-1',
        partId: 'p-1',
        field: 'text',
        delta: 'hello',
      });
    });

    it('normalizes message.part.removed without envelope', () => {
      const data = { sessionID: 'ses-1', messageID: 'msg-1', partID: 'p-1' };
      expect(normalizeCliEvent('message.part.removed', data)).toEqual({
        type: 'message.part.removed',
        sessionId: 'ses-1',
        messageId: 'msg-1',
        partId: 'p-1',
      });
    });
  });

  describe('service events', () => {
    it('normalizes session.status without envelope', () => {
      expect(
        normalizeCliEvent('session.status', {
          sessionID: 'ses-1',
          status: { type: 'busy' },
        })
      ).toEqual({
        type: 'session.status',
        sessionId: 'ses-1',
        status: { type: 'busy' },
      });
    });

    it('normalizes session.created without envelope', () => {
      expect(
        normalizeCliEvent('session.created', { info: { id: 'ses-1', title: 'CLI Session' } })
      ).toEqual({
        type: 'session.created',
        info: { id: 'ses-1', parentID: undefined, title: 'CLI Session' },
      });
    });

    it('normalizes session.error without envelope', () => {
      expect(
        normalizeCliEvent('session.error', {
          error: 'Something broke',
          sessionID: 'ses-1',
        })
      ).toEqual({
        type: 'session.error',
        error: 'Something broke',
        sessionId: 'ses-1',
      });
    });

    it('normalizes session.idle without envelope', () => {
      expect(normalizeCliEvent('session.idle', { sessionID: 'ses-1' })).toEqual({
        type: 'session.idle',
        sessionId: 'ses-1',
      });
    });

    it('normalizes question.asked without envelope', () => {
      const data = {
        id: 'q-1',
        tool: { callID: 'call-1' },
        questions: [
          {
            question: 'Continue?',
            header: 'Approval',
            options: [{ label: 'Yes', description: '' }],
          },
        ],
      };
      expect(normalizeCliEvent('question.asked', data)).toEqual({
        type: 'question.asked',
        requestId: 'q-1',
        questions: [
          {
            question: 'Continue?',
            header: 'Approval',
            options: [{ label: 'Yes', description: '' }],
          },
        ],
      });
    });
  });

  describe('stopped events', () => {
    it('normalizes complete to stopped', () => {
      expect(normalizeCliEvent('complete', { currentBranch: 'main' })).toEqual({
        type: 'stopped',
        reason: 'complete',
        branch: 'main',
      });
    });

    it('normalizes interrupted to stopped', () => {
      expect(normalizeCliEvent('interrupted', {})).toEqual({
        type: 'stopped',
        reason: 'interrupted',
      });
    });

    it('normalizes fatal error to stopped', () => {
      expect(normalizeCliEvent('error', { fatal: true })).toEqual({
        type: 'stopped',
        reason: 'error',
      });
    });

    it('normalizes non-fatal error to warning', () => {
      expect(normalizeCliEvent('error', { fatal: false })).toEqual({
        type: 'warning',
      });
    });

    it('normalizes wrapper_disconnected to stopped', () => {
      expect(normalizeCliEvent('wrapper_disconnected', {})).toEqual({
        type: 'stopped',
        reason: 'disconnected',
      });
    });
  });

  describe('invalid data', () => {
    it('returns null for unknown event type', () => {
      expect(normalizeCliEvent('totally.unknown', { foo: 'bar' })).toBeNull();
    });

    it('returns null when message.updated data is missing info', () => {
      expect(normalizeCliEvent('message.updated', {})).toBeNull();
    });

    it('returns null when session.status has invalid status', () => {
      expect(
        normalizeCliEvent('session.status', {
          sessionID: 'ses-1',
          status: 'busy',
        })
      ).toBeNull();
    });

    it('returns null when message.part.delta is missing required fields', () => {
      expect(normalizeCliEvent('message.part.delta', { sessionID: 'ses-1' })).toBeNull();
    });
  });
});
