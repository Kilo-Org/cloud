import { describe, expect, it } from 'vitest';
import {
  boundIngestEvent,
  isWithinIngestEventLimit,
  jsonStringAppendByteLength,
  jsonStringByteLength,
  MAX_INGEST_EVENT_BYTES,
  slimPersistedKilocodeEvent,
  utf8ByteLength,
} from './ingest-frame.js';

describe('slimPersistedKilocodeEvent', () => {
  it('keeps cheap user message fields and drops summary diffs plus raw errors', () => {
    expect(
      slimPersistedKilocodeEvent({
        event: 'message.updated',
        properties: {
          info: {
            id: 'msg_user',
            sessionID: 'kilo_1',
            role: 'user',
            model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
            variant: 'high',
            agent: 'code',
            time: { created: 1 },
            summary: { title: 'compact', diffs: [{ before: 'large diff' }] },
            error: { data: { message: 'failed', responseBody: 'private' } },
          },
        },
      })
    ).toEqual({
      event: 'message.updated',
      properties: {
        info: {
          id: 'msg_user',
          sessionID: 'kilo_1',
          role: 'user',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          variant: 'high',
          agent: 'code',
          time: { created: 1 },
          summary: { title: 'compact' },
          error: 'Assistant request failed',
        },
      },
    });
  });

  it('keeps cheap assistant identity fields', () => {
    expect(
      slimPersistedKilocodeEvent({
        event: 'message.updated',
        properties: {
          info: {
            id: 'msg_asst',
            sessionID: 'kilo_1',
            role: 'assistant',
            parentID: 'msg_user',
            providerID: 'anthropic',
            modelID: 'claude-sonnet-4',
            agent: 'code',
            variant: 'high',
            time: { created: 1, completed: 2 },
          },
        },
      })
    ).toEqual({
      event: 'message.updated',
      properties: {
        info: {
          id: 'msg_asst',
          sessionID: 'kilo_1',
          role: 'assistant',
          parentID: 'msg_user',
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4',
          agent: 'code',
          variant: 'high',
          time: { created: 1, completed: 2 },
        },
      },
    });
  });

  it('keeps reasoning text and time while dropping patch, snapshot, and data URLs', () => {
    expect(
      slimPersistedKilocodeEvent({
        event: 'message.part.updated',
        properties: {
          sessionID: 'kilo_1',
          part: {
            type: 'reasoning',
            id: 'part_1',
            sessionID: 'kilo_1',
            messageID: 'msg_asst',
            text: 'thinking',
            time: { start: 1 },
            metadata: { diff: 'large' },
            snapshot: { huge: true },
            patch: 'large patch',
            url: 'data:image/png;base64,abc',
            source: { content: 'large source', text: { value: 'secret', start: 0, end: 1 } },
          },
        },
      })
    ).toEqual({
      event: 'message.part.updated',
      properties: {
        sessionID: 'kilo_1',
        part: {
          type: 'reasoning',
          id: 'part_1',
          sessionID: 'kilo_1',
          messageID: 'msg_asst',
          text: 'thinking',
          time: { start: 1 },
          url: '',
          source: { text: { value: '', start: 0, end: 1 } },
        },
      },
    });
  });

  it('keeps trimmed tool input/output and drops tool metadata', () => {
    expect(
      slimPersistedKilocodeEvent({
        event: 'message.part.updated',
        properties: {
          part: {
            type: 'tool',
            id: 'part_tool',
            messageID: 'msg_asst',
            state: {
              status: 'running',
              input: { path: 'src/a.ts' },
              output: 'ok',
              metadata: { diff: 'large' },
            },
          },
        },
      })
    ).toEqual({
      event: 'message.part.updated',
      properties: {
        part: {
          type: 'tool',
          id: 'part_tool',
          messageID: 'msg_asst',
          state: {
            status: 'running',
            input: { path: 'src/a.ts' },
            output: 'ok',
          },
        },
      },
    });
  });

  it('keeps task child-session linkage and routed model while dropping other tool metadata', () => {
    const childSessionId = `ses_${'a'.repeat(26)}`;
    expect(
      slimPersistedKilocodeEvent({
        event: 'message.part.updated',
        properties: {
          part: {
            type: 'tool',
            id: 'part_task',
            messageID: 'msg_asst',
            tool: 'task',
            state: {
              status: 'running',
              input: { description: 'Explore repo', subagent_type: 'explore' },
              metadata: {
                sessionId: childSessionId,
                model: { providerID: 'kilo', modelID: 'anthropic/claude-opus-4.6' },
                diff: 'large',
                snapshot: { huge: true },
              },
            },
          },
        },
      })
    ).toEqual({
      event: 'message.part.updated',
      properties: {
        part: {
          type: 'tool',
          id: 'part_task',
          messageID: 'msg_asst',
          tool: 'task',
          state: {
            status: 'running',
            input: { description: 'Explore repo', subagent_type: 'explore' },
            metadata: {
              sessionId: childSessionId,
              model: { providerID: 'kilo', modelID: 'anthropic/claude-opus-4.6' },
            },
          },
        },
      },
    });
  });

  it.each([
    ['no linkage fields', { diff: 'large' }],
    ['malformed session id', { sessionId: 42 }],
    ['incomplete model only', { model: { providerID: 'kilo' } }],
  ])('drops tool metadata that carries no usable child-session linkage (%s)', (_name, metadata) => {
    expect(
      slimPersistedKilocodeEvent({
        event: 'message.part.updated',
        properties: {
          part: {
            type: 'tool',
            id: 'part_task',
            messageID: 'msg_asst',
            tool: 'task',
            state: { status: 'running', input: {}, metadata },
          },
        },
      })
    ).toEqual({
      event: 'message.part.updated',
      properties: {
        part: {
          type: 'tool',
          id: 'part_task',
          messageID: 'msg_asst',
          tool: 'task',
          state: { status: 'running', input: {} },
        },
      },
    });
  });

  it('drops wrapper top-level aliases for other persisted events too', () => {
    expect(
      slimPersistedKilocodeEvent({
        event: 'session.status',
        type: 'session.status',
        sessionID: 'top_level_alias',
        properties: { sessionID: 'kilo_1', status: { type: 'busy' } },
      })
    ).toEqual({
      event: 'session.status',
      type: 'session.status',
      properties: { sessionID: 'kilo_1', status: { type: 'busy' } },
    });
    expect(
      slimPersistedKilocodeEvent({
        event: 'session.status',
        properties: null,
        extra: 'kept because properties is not a record',
      })
    ).toEqual({
      event: 'session.status',
      properties: null,
      extra: 'kept because properties is not a record',
    });
  });

  it('drops wrapper top-level info and part aliases from persist payload', () => {
    const info = {
      id: 'msg_user',
      role: 'user',
      model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      summary: { diffs: [{ before: 'large diff' }] },
      error: { data: { message: 'failed', responseBody: 'private' } },
    };
    const messageProperties = { info };
    expect(
      slimPersistedKilocodeEvent({
        ...messageProperties,
        event: 'message.updated',
        type: 'message.updated',
        properties: messageProperties,
      })
    ).toEqual({
      event: 'message.updated',
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg_user',
          role: 'user',
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
          error: 'Assistant request failed',
        },
      },
    });

    const part = {
      type: 'reasoning',
      id: 'part_1',
      text: 'thinking',
      time: { start: 1 },
      snapshot: { huge: true },
      patch: 'large patch',
    };
    const partProperties = { sessionID: 'kilo_1', part };
    expect(
      slimPersistedKilocodeEvent({
        ...partProperties,
        event: 'message.part.updated',
        type: 'message.part.updated',
        properties: partProperties,
      })
    ).toEqual({
      event: 'message.part.updated',
      type: 'message.part.updated',
      properties: {
        sessionID: 'kilo_1',
        part: { type: 'reasoning', id: 'part_1', text: 'thinking', time: { start: 1 } },
      },
    });
  });
});

describe('isWithinIngestEventLimit', () => {
  it('enforces the cap in exact UTF-8 bytes', () => {
    expect(isWithinIngestEventLimit('a'.repeat(MAX_INGEST_EVENT_BYTES))).toBe(true);
    expect(isWithinIngestEventLimit('a'.repeat(MAX_INGEST_EVENT_BYTES + 1))).toBe(false);
    expect(isWithinIngestEventLimit('é'.repeat(MAX_INGEST_EVENT_BYTES / 2))).toBe(true);
    expect(isWithinIngestEventLimit('é'.repeat(MAX_INGEST_EVENT_BYTES / 2 + 1))).toBe(false);
    expect(isWithinIngestEventLimit('€'.repeat(Math.floor(MAX_INGEST_EVENT_BYTES / 3) + 1))).toBe(
      false
    );
    expect(isWithinIngestEventLimit({ text: 'a'.repeat(MAX_INGEST_EVENT_BYTES) })).toBe(false);
  });

  it('counts astral characters as four UTF-8 bytes at the cap boundary', () => {
    const emoji = '😀';
    const atCap = emoji.repeat(MAX_INGEST_EVENT_BYTES / 4);
    const overCap = emoji.repeat(MAX_INGEST_EVENT_BYTES / 4 + 1);
    expect(utf8ByteLength(emoji)).toBe(4);
    expect(utf8ByteLength('a😀é€\ud800')).toBe(new TextEncoder().encode('a😀é€\ud800').byteLength);
    expect(isWithinIngestEventLimit(atCap)).toBe(true);
    expect(isWithinIngestEventLimit(overCap)).toBe(false);
  });

  it('counts unpaired surrogate code units as three UTF-8 bytes at the cap boundary', () => {
    const unpaired = '\ud800';
    const atCap = unpaired.repeat(Math.floor(MAX_INGEST_EVENT_BYTES / 3));
    const overCap = unpaired.repeat(Math.floor(MAX_INGEST_EVENT_BYTES / 3) + 1);
    expect(utf8ByteLength(unpaired)).toBe(3);
    expect(isWithinIngestEventLimit(atCap)).toBe(true);
    expect(isWithinIngestEventLimit(overCap)).toBe(false);
  });

  it('handles every UTF-8 length and surrogate boundary like TextEncoder', () => {
    const samples = [
      '\u0000',
      '\u007f',
      '\u0080',
      '\u07ff',
      '\u0800',
      '\uffff',
      '\ud7ff',
      '\ue000',
      '\ud800',
      '\udbff',
      '\udc00',
      '\udfff',
      '\ud800a',
      '\ud800\udc00',
      '\udbff\udfff',
      '\udfff\ud800',
      '\uffffa',
      '\udbff\udfffa',
      '\u{10000}',
      '\u{10ffff}',
      'a\ud800\udc00b\ud800c\u0800\uffff',
    ];
    for (const sample of samples) {
      expect(utf8ByteLength(sample)).toBe(new TextEncoder().encode(sample).byteLength);
    }
  });
});

describe('jsonStringAppendByteLength', () => {
  it('matches accumulated JSON UTF-8 bytes for escapes, multi-byte text, and split surrogate pairs', () => {
    const high = String.fromCharCode(0xd83d);
    const low = String.fromCharCode(0xde00);
    const cases: { initial: string; chunks: string[] }[] = [
      { initial: '', chunks: ['ascii', ' text'] },
      { initial: '', chunks: ['é€', '"\\\n\u0001', 'more'] },
      { initial: '', chunks: [high, low, high, 'x', low] },
      { initial: `prefix${high}${low}`, chunks: ['tail', `${high}${low}`] },
      { initial: `split${high}`, chunks: [`${low}tail`, 'é'] },
    ];
    for (const { initial, chunks } of cases) {
      let text = initial;
      let bytes = jsonStringByteLength(text);
      for (const chunk of chunks) {
        bytes += jsonStringAppendByteLength(text, chunk);
        text += chunk;
        const expected = new TextEncoder().encode(JSON.stringify(text)).byteLength;
        expect(jsonStringByteLength(text)).toBe(expected);
        expect(bytes).toBe(expected);
      }
    }
  });
});

describe('boundIngestEvent', () => {
  const sessionID = 'ses_child';
  const source = {
    version: 'v2' as const,
    session: {
      id: sessionID,
      location: { directory: '/workspace/app' },
      time: { created: 1, updated: 2 },
    },
  };
  const huge = 'x'.repeat(MAX_INGEST_EVENT_BYTES);

  it('leaves an event that already fits unchanged', () => {
    const event = { type: 'kilo.chunk', properties: { text: 'hi' } };
    expect(boundIngestEvent(event)).toBe(event);
  });

  it('projects an oversized provider error to the bounded public form', () => {
    const bounded = boundIngestEvent({
      type: 'session.error',
      properties: {
        error: { name: 'APIError', data: { message: 'provider failed', responseBody: huge } },
      },
    });
    expect(bounded).not.toBeNull();
    expect(typeof bounded!.properties.error).toBe('string');
    expect(isWithinIngestEventLimit(bounded)).toBe(true);
  });

  it('projects oversized session and message errors to the bounded public form', () => {
    const sessionBounded = boundIngestEvent({
      type: 'session.turn.close',
      properties: {
        error: { name: 'APIError', data: { message: 'provider failed', responseBody: huge } },
      },
    });
    expect(sessionBounded).not.toBeNull();
    expect(typeof sessionBounded!.properties.error).toBe('string');
    expect(JSON.stringify(sessionBounded)).not.toContain(huge);
    expect(isWithinIngestEventLimit(sessionBounded)).toBe(true);

    const messageBounded = boundIngestEvent({
      type: 'message.updated',
      properties: {
        sessionID: 'kilo_1',
        info: {
          id: 'msg_1',
          role: 'assistant',
          summary: { diffs: [{ patch: huge }] },
        },
      },
    });
    expect(messageBounded).not.toBeNull();
    expect(messageBounded!.properties.info).not.toHaveProperty('summary');
    expect(JSON.stringify(messageBounded)).not.toContain(huge);
    expect(isWithinIngestEventLimit(messageBounded)).toBe(true);
  });

  it('projects an oversized part retry error to the bounded public form', () => {
    const bounded = boundIngestEvent({
      type: 'message.part.updated',
      properties: {
        sessionID: 'kilo_1',
        part: {
          id: 'part_1',
          sessionID: 'kilo_1',
          messageID: 'msg_1',
          type: 'retry',
          error: { name: 'APIError', data: { message: 'retry failed', responseBody: huge } },
        },
      },
    });
    expect(bounded).not.toBeNull();
    expect(JSON.stringify(bounded)).not.toContain(huge);
    expect(isWithinIngestEventLimit(bounded)).toBe(true);
  });

  it('strips oversized top-level conversation fields through the event schema', () => {
    const sourceBounded = boundIngestEvent({
      type: 'conversation.source',
      properties: { sessionID, source, extra: huge },
    });
    expect(sourceBounded).toEqual({
      type: 'conversation.source',
      properties: { sessionID, source },
    });

    const messageBounded = boundIngestEvent({
      type: 'conversation.message.updated',
      properties: {
        sessionID,
        source,
        message: {
          id: 'msg_1',
          type: 'assistant',
          time: { created: 2 },
          content: [{ type: 'text', text: 'hello' }],
        },
        extra: huge,
      },
    });
    expect(messageBounded).not.toBeNull();
    expect(messageBounded!.properties).not.toHaveProperty('extra');
    expect(isWithinIngestEventLimit(messageBounded)).toBe(true);

    const eventBounded = boundIngestEvent({
      type: 'conversation.event',
      properties: {
        sessionID,
        source: { version: 'v2' },
        extra: huge,
        event: {
          id: 'evt_1',
          type: 'session.status',
          data: { sessionID },
          extraEvent: 'ignored',
        },
      },
    });
    expect(eventBounded).toEqual({
      type: 'conversation.event',
      properties: {
        sessionID,
        source: { version: 'v2' },
        event: { id: 'evt_1', type: 'session.status', data: { sessionID } },
      },
    });
  });

  it('forwards the slimmed form of an oversized part update', () => {
    const bounded = boundIngestEvent({
      type: 'message.part.updated',
      properties: {
        sessionID: 'kilo_1',
        part: {
          id: 'part_1',
          sessionID: 'kilo_1',
          messageID: 'msg_1',
          type: 'edit',
          text: 'done',
          patch: huge,
          snapshot: { data: huge },
          metadata: { diff: huge },
        },
      },
    });
    expect(bounded).not.toBeNull();
    expect(bounded!.properties.part).not.toHaveProperty('patch');
    expect(bounded!.properties.part).not.toHaveProperty('snapshot');
    expect(bounded!.properties.part).not.toHaveProperty('metadata');
    expect(JSON.stringify(bounded)).not.toContain(huge);
    expect(isWithinIngestEventLimit(bounded)).toBe(true);
  });

  it('drops an event whose bounded form still exceeds the cap', () => {
    expect(
      boundIngestEvent({
        type: 'message.part.updated',
        properties: {
          sessionID: 'kilo_1',
          part: {
            id: 'part_1',
            sessionID: 'kilo_1',
            messageID: 'msg_1',
            type: 'text',
            text: huge,
          },
        },
      })
    ).toBeNull();
  });
});
