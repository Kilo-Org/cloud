import { createConversationSourceReader } from './conversation-source';
import { cloudSessionMessagesPageSchema, cloudSessionMessagesPageWireSchema } from './schemas';
import type { CloudAgentEvent } from './cloud-conversation-schemas';
import type { MessageInfo } from './types';
import {
  hasIncompleteKilo2Assets,
  hasUnresolvedKilo2Assets,
  isCompactionSummaryPart,
  kilo2AssetKey,
  kilo2PartPosition,
  kilo2Projection,
  kilo2ToolFileId,
  readKilo2Messages,
} from './kilo2-source-messages';
import { NATIVE_MESSAGE_MAX_PARTS } from './limits';
import {
  kilo2MessageSchema,
  kilo2PartFileId,
  kilo2PartId,
  kilo2SummaryPartId,
  type Kilo2Message,
} from '@kilocode/session-ingest-contracts';
import { findLatestContextUsage } from './context-usage';

const session = {
  id: 'ses_source',
  location: { directory: '/workspace/app' },
  time: { created: 1, updated: 2 },
  model: { providerID: 'kilo', id: 'fake' },
};
const source = { version: 'v2' as const, session };
const user = { id: 'msg_user', type: 'user', time: { created: 1 }, text: 'remember this' };
const assistant = {
  id: 'msg_assistant',
  type: 'assistant',
  time: { created: 2, completed: 3 },
  content: [
    { type: 'reasoning', text: 'thinking', native: { signature: 'provider-replay-field' } },
    { type: 'text', text: 'done' },
    {
      type: 'tool',
      id: 'call_shell',
      name: 'shell',
      state: {
        status: 'completed',
        input: { command: 'pwd' },
        content: [{ type: 'text', text: '/workspace/app' }],
      },
    },
  ],
};
const page = {
  kind: 'success',
  source,
  info: { id: session.id },
  messages: [{ message: user }, { message: assistant, parentID: user.id }],
  nextCursor: null,
  omittedItemCount: 0,
  updateCursor: 8,
  totalCostMicrodollars: 0,
};
function wire(type: string, properties: unknown): CloudAgentEvent {
  return {
    eventId: 1,
    cursor: 8,
    sessionId: 'workspace_test',
    streamEventType: 'kilocode',
    timestamp: '2026-10-23T09:00:00Z',
    data: { type, properties },
  };
}

describe('versioned native conversation sources', () => {
  it.each(['user', 'assistant'])(
    'retains the native %s model variant in history and live updates',
    type => {
      const message = {
        ...(type === 'user' ? user : assistant),
        model: { providerID: 'kilo', id: 'fake', variant: 'high' },
      };
      const display = cloudSessionMessagesPageSchema.parse({
        ...page,
        messages: [{ message }],
      });
      expect(display?.messages[0].info).toMatchObject({ variant: 'high' });
      const events = createConversationSourceReader().read(
        wire('conversation.message.updated', {
          sessionID: session.id,
          source,
          message,
        })
      ).events;
      expect(events[0]).toMatchObject({ type: 'message.updated', info: { variant: 'high' } });
    }
  );

  it('uses the session variant only when the native message has no model selection', () => {
    const selectedSession = { ...session, model: { ...session.model, variant: 'high' } };
    const nativeAssistant = kilo2MessageSchema.parse(assistant);
    expect(
      readKilo2Messages(selectedSession, [user, nativeAssistant]).map(item => item.info.variant)
    ).toEqual(['high', 'high']);
    expect(
      readKilo2Messages(selectedSession, [{ ...nativeAssistant, model: session.model }])[0]?.info
        .variant
    ).toBeUndefined();
  });

  it('keeps native fields on the wire and builds the shared display model only inside the SDK', () => {
    expect(cloudSessionMessagesPageWireSchema.parse(page)).toEqual(page);
    const display = cloudSessionMessagesPageSchema.parse(page);
    expect(display?.sourceVersion).toBe('v2');
    expect(display?.messages[0].parts[0]).toMatchObject({ type: 'text', text: 'remember this' });
    expect(display?.messages[1].info).toMatchObject({
      role: 'assistant',
      parentID: user.id,
      modelID: 'fake',
    });
    expect(display?.messages[1].parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'reasoning', text: 'thinking' }),
        expect.objectContaining({
          type: 'tool',
          tool: 'bash',
          state: expect.objectContaining({ status: 'completed', output: '/workspace/app' }),
        }),
      ])
    );
    expect(page.messages[1].message).toEqual(assistant);
  });

  it('counts native messages it cannot show as omitted, but not a compaction in progress', () => {
    const display = cloudSessionMessagesPageSchema.parse({
      ...page,
      messages: [
        ...page.messages,
        { message: { id: 'msg_unknown', type: 'future-kind', time: { created: 4 } } },
        {
          message: {
            id: 'msg_compacting',
            type: 'compaction',
            status: 'running',
            time: { created: 5 },
          },
        },
      ],
    });
    expect(display?.messages.map(message => message.info.id)).toEqual([
      user.id,
      assistant.id,
      'msg_compacting',
    ]);
    expect(display?.omittedItemCount).toBe(1);
  });

  it.each(['pending', 'running', 'completed', 'failed'])(
    'projects a stable %s compaction marker in history and live updates',
    status => {
      const message = {
        id: 'msg_compaction',
        type: 'compaction',
        status,
        reason: 'manual',
        time: { created: 4 },
        summary: 'Internal context summary',
        ...(status === 'failed' ? { error: { type: 'model', message: 'Model unavailable' } } : {}),
      };
      const history = cloudSessionMessagesPageSchema.parse({
        ...page,
        messages: [{ message }],
      })?.messages[0];
      expect(history?.info).toMatchObject({
        id: message.id,
        role: 'assistant',
        summary: true,
        time: { created: 4 },
      });
      expect(history?.parts).toEqual([
        {
          id: kilo2PartId(message.id, 0),
          sessionID: session.id,
          messageID: message.id,
          type: 'compaction',
          auto: false,
        },
        ...(status === 'completed'
          ? [
              {
                id: `${kilo2PartId(message.id, 0)}_summary`,
                sessionID: session.id,
                messageID: message.id,
                type: 'text',
                text: 'Internal context summary',
                metadata: { compactionSummary: true },
              },
            ]
          : []),
      ]);
      const terminal = status === 'completed' || status === 'failed';
      expect(history?.info.role === 'assistant' ? history.info.time.completed : undefined).toBe(
        terminal ? 4 : undefined
      );
      if (status === 'failed')
        expect(history?.info).toMatchObject({ error: { data: { message: 'Model unavailable' } } });
      const live = createConversationSourceReader().read(
        wire('conversation.message.updated', { sessionID: session.id, source, message })
      ).events;
      expect(live).toEqual([
        { type: 'message.updated', info: history?.info },
        ...(history?.parts ?? []).map(part => ({ type: 'message.part.updated', part })),
      ]);
      expect(message.summary).toBe('Internal context summary');
    }
  );

  it('keeps the prior context reading when a native compaction fails', () => {
    const messages = readKilo2Messages(session, [
      {
        ...kilo2MessageSchema.parse(assistant),
        model: session.model,
        tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      {
        id: 'msg_failed_compaction',
        type: 'compaction',
        status: 'failed',
        time: { created: 4 },
      },
    ]);
    expect(findLatestContextUsage(messages)).toMatchObject({ contextTokens: 110 });
    expect(messages[1]?.info).toMatchObject({
      error: { data: { message: 'Context compaction failed' } },
    });
  });

  it('keeps compaction content positions and identities stable through completion and reload', () => {
    const reader = createConversationSourceReader();
    const message = {
      id: 'msg_compaction',
      type: 'compaction',
      status: 'running',
      reason: 'auto',
      time: { created: 4 },
      content: [{ type: 'reasoning', text: 'Summarizing', time: { created: 4 } }],
    };
    const running = reader.read(
      wire('conversation.message.updated', { sessionID: session.id, source, message })
    ).events;
    const completedMessage = { ...message, status: 'completed', summary: 'Internal summary' };
    const completed = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: completedMessage,
      })
    ).events;
    expect(running[1]).toMatchObject({
      part: { id: kilo2PartId(message.id, 0), type: 'compaction', auto: true },
    });
    const restored = readKilo2Messages(session, [completedMessage])[0];
    expect(completed[0]).toMatchObject({ type: 'message.updated', info: restored.info });
    // The compaction marker and reasoning are unchanged, so completion emits
    // only the newly added summary part.
    expect(completed.slice(1)).toEqual([{ type: 'message.part.updated', part: restored.parts[1] }]);
    expect(restored.parts[2]).toMatchObject({
      id: kilo2PartId(message.id, 1),
      type: 'reasoning',
    });
    reader.observeProjected([restored]);
    expect(
      reader.read(
        wire('conversation.event', {
          sessionID: session.id,
          source: { version: 'v2' },
          event: {
            id: 'evt_reasoning',
            type: 'session.reasoning.ended',
            data: {
              sessionID: session.id,
              assistantMessageID: message.id,
              ordinal: 0,
              text: 'Summarizing',
            },
          },
        })
      ).events[0]
    ).toMatchObject({ part: { id: kilo2PartId(message.id, 1) } });
  });

  it.each([undefined, '', '   '])('does not invent an absent compaction summary: %j', summary => {
    const [message] = readKilo2Messages(session, [
      {
        id: 'msg_compaction',
        type: 'compaction',
        status: 'completed',
        time: { created: 4 },
        summary,
      },
    ]);
    expect(message.parts).toHaveLength(1);
    expect(message.parts[0].type).toBe('compaction');
  });

  it.each([
    ['a completed time without status', { time: { created: 4, completed: 5 } }, true],
    ['a failed status', { status: 'failed', time: { created: 4, completed: 5 } }, false],
    [
      'an error',
      { time: { created: 4, completed: 5 }, error: { type: 'unknown', message: 'x' } },
      false,
    ],
  ])(
    'projects the summary for a compaction with %s only when it is displayed as completed',
    (_, fields, shown) => {
      const [message] = readKilo2Messages(session, [
        { id: 'msg_compaction', type: 'compaction', summary: 'Saved summary', ...fields },
      ]);
      expect(message.info.role === 'assistant' && message.info.time.completed).toBe(5);
      expect(message.parts.some(isCompactionSummaryPart)).toBe(shown);
    }
  );

  it('does not count the displayed summary as native text when restoring a live layout', () => {
    const reader = createConversationSourceReader();
    const [message] = readKilo2Messages(session, [
      {
        id: 'msg_compaction',
        type: 'compaction',
        status: 'completed',
        time: { created: 4 },
        summary: 'Saved summary',
        content: [{ type: 'text', text: 'Native text' }],
      },
    ]);
    reader.observeProjected([message]);
    const update = reader.read(
      wire('conversation.event', {
        sessionID: session.id,
        source: { version: 'v2' },
        event: {
          id: 'evt_text',
          type: 'session.text.ended',
          data: {
            sessionID: session.id,
            assistantMessageID: message.info.id,
            ordinal: 0,
            text: 'Native text',
          },
        },
      })
    ).events;
    expect(update[0]).toMatchObject({
      part: { id: kilo2PartId(message.info.id, 1), text: 'Native text' },
    });
  });

  it('supports v1 data and rejects unknown source versions', () => {
    const sourceReader = createConversationSourceReader();
    const reader = { read: (raw: CloudAgentEvent) => sourceReader.read(raw).events };
    expect(
      reader.read(
        wire('message.updated', {
          info: { id: 'msg_v1', sessionID: session.id, role: 'user', time: { created: 1 } },
        })
      )
    ).toEqual([
      expect.objectContaining({
        type: 'message.updated',
        info: expect.objectContaining({ id: 'msg_v1' }),
      }),
    ]);
    expect(
      cloudSessionMessagesPageWireSchema.safeParse({ ...page, source: { version: 'v3' } }).success
    ).toBe(false);
  });

  it('uses one display projection for native snapshots and live updates', () => {
    const sourceReader = createConversationSourceReader();
    const reader = { read: (raw: CloudAgentEvent) => sourceReader.read(raw).events };
    const events = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: assistant,
        parentID: user.id,
      })
    );
    const display = cloudSessionMessagesPageSchema.parse(page)?.messages[1];
    expect(events[0]).toEqual({ type: 'message.updated', info: display?.info });
    expect(events.slice(1)).toEqual(
      display?.parts.map(part => ({ type: 'message.part.updated', part }))
    );
  });

  it.each(['running', 'completed'] as const)(
    'links %s native subagents in snapshots and live updates',
    status => {
      const childId = `ses_${'b'.repeat(26)}`;
      const message = {
        ...assistant,
        content: [
          {
            type: 'tool',
            id: 'call_subagent',
            name: 'subagent',
            state: {
              status,
              input: { agent: 'explore', description: 'Inspect commands', prompt: 'Run pwd' },
              metadata: { sessionID: childId, status: 'running' },
              content: [{ type: 'text', text: 'Delegated' }],
            },
          },
        ],
      };
      const display = cloudSessionMessagesPageSchema.parse({
        ...page,
        messages: [{ message }],
      });
      expect(display?.messages[0].parts[0]).toMatchObject({
        tool: 'task',
        state: {
          status,
          input: { subagent_type: 'explore', description: 'Inspect commands' },
          metadata: { sessionId: childId },
        },
      });
      const events = createConversationSourceReader().read(
        wire('conversation.message.updated', { sessionID: session.id, source, message })
      ).events;
      expect(events[1]).toEqual({
        type: 'message.part.updated',
        part: display?.messages[0].parts[0],
      });
      // Display aliases must not change native history or its replay fields.
      expect(message.content[0].state.metadata).toEqual({ sessionID: childId, status: 'running' });
    }
  );

  it.each([undefined, 12, ['ses_invalid']])(
    'does not create a child session link from invalid native metadata %j',
    sessionID => {
      const display = cloudSessionMessagesPageSchema.parse({
        ...page,
        messages: [
          {
            message: {
              ...assistant,
              content: [
                {
                  type: 'tool',
                  id: 'call_subagent',
                  name: 'subagent',
                  state: {
                    status: 'running',
                    input: { agent: 'explore' },
                    metadata: { sessionID },
                  },
                },
              ],
            },
          },
        ],
      });
      const part = display?.messages[0].parts[0];
      if (part?.type !== 'tool' || part.state.status !== 'running')
        throw new Error('Expected a running subagent tool');
      expect(part.state.metadata?.sessionId).toBeUndefined();
    }
  );

  it('streams native text with stable identities and ignores stale deltas after a completed snapshot', () => {
    const sourceReader = createConversationSourceReader();
    const reader = { read: (raw: CloudAgentEvent) => sourceReader.read(raw).events };
    const event = {
      id: 'evt_delta',
      type: 'session.text.delta',
      data: { sessionID: session.id, assistantMessageID: assistant.id, ordinal: 0, delta: 'chunk' },
    };
    const raw = wire('conversation.event', {
      sessionID: session.id,
      source: { version: 'v2' },
      event,
    });
    expect(reader.read(raw)).toEqual([
      {
        type: 'message.part.delta',
        sessionId: session.id,
        messageId: assistant.id,
        partId: `${assistant.id}_000000`,
        field: 'text',
        delta: 'chunk',
      },
    ]);
    reader.read(
      wire('conversation.message.updated', { sessionID: session.id, source, message: assistant })
    );
    expect(reader.read(raw)).toEqual([]);
  });

  it('rejects malformed native text and reasoning payloads without throwing', () => {
    const reader = createConversationSourceReader();
    const emit = (type: string, data: Record<string, unknown>) =>
      reader.read(
        wire('conversation.event', {
          sessionID: session.id,
          source: { version: 'v2' },
          event: {
            id: `evt_${type}`,
            type,
            data: { sessionID: session.id, assistantMessageID: assistant.id, ordinal: 0, ...data },
          },
        })
      ).events;

    expect(emit('session.text.delta', { delta: 1 })).toEqual([]);
    expect(emit('session.text.delta', {})).toEqual([]);
    expect(emit('session.text.ended', {})).toEqual([]);
    expect(emit('session.text.done', {})).toEqual([]);
    expect(emit('session.reasoning.ended', { text: 2 })).toEqual([]);
    expect(emit('session.reasoning.done', { text: 2 })).toEqual([]);
    expect(emit('session.text.started', {})).toEqual([
      expect.objectContaining({ type: 'message.part.updated' }),
    ]);
  });

  it('ignores late deltas after a completed projected snapshot', () => {
    const sourceReader = createConversationSourceReader();
    sourceReader.observeProjected([
      {
        info: {
          id: assistant.id,
          sessionID: session.id,
          role: 'assistant',
          time: { created: 2, completed: 3 },
        } as MessageInfo,
        parts: [
          {
            id: `${assistant.id}_000000`,
            sessionID: session.id,
            messageID: assistant.id,
            type: 'text',
            text: 'done',
          },
          {
            id: `${assistant.id}_000001`,
            sessionID: session.id,
            messageID: assistant.id,
            type: 'reasoning',
            text: 'thinking',
            time: { start: 2 },
          },
        ],
      },
    ]);
    const emit = (type: string, ordinal: number, data: object = {}) =>
      sourceReader.read(
        wire('conversation.event', {
          sessionID: session.id,
          source: { version: 'v2' },
          event: {
            id: `evt_${type}`,
            type,
            data: { sessionID: session.id, assistantMessageID: assistant.id, ordinal, ...data },
          },
        })
      ).events;
    expect(emit('session.text.delta', 0, { delta: 'late' })).toEqual([]);
    expect(emit('session.reasoning.delta', 0, { delta: 'late' })).toEqual([]);
    expect(emit('session.reasoning.ended', 0, { text: 'thinking' })).toEqual([
      expect.objectContaining({
        type: 'message.part.updated',
        part: expect.objectContaining({ id: `${assistant.id}_000001` }),
      }),
    ]);
  });

  it('stops tracking new items of a message past the part limit', () => {
    const reader = createConversationSourceReader();
    const start = (ordinal: number) =>
      reader.read(
        wire('conversation.event', {
          sessionID: session.id,
          source: { version: 'v2' },
          event: {
            id: `evt_${ordinal}`,
            type: 'session.reasoning.started',
            created: 1,
            data: { sessionID: session.id, assistantMessageID: 'msg_flood', ordinal },
          },
        })
      ).events;
    for (let index = 0; index < 4096; index += 1) expect(start(index * 7)).toHaveLength(1);
    expect(start(1)).toEqual([]);
    // An item that is already tracked still updates.
    expect(start(7)).toHaveLength(1);
  });

  it('accepts .done as an alias for .ended terminal text and reasoning events', () => {
    const read = (startType: string, terminalType: string) => {
      const reader = createConversationSourceReader();
      reader.read(
        wire('conversation.event', {
          sessionID: session.id,
          source: { version: 'v2' },
          event: {
            id: `evt_start_${startType}`,
            type: startType,
            created: 10,
            data: { sessionID: session.id, assistantMessageID: 'msg_alias', ordinal: 0 },
          },
        })
      );
      return reader.read(
        wire('conversation.event', {
          sessionID: session.id,
          source: { version: 'v2' },
          event: {
            id: `evt_terminal_${terminalType}`,
            type: terminalType,
            created: 30,
            data: {
              sessionID: session.id,
              assistantMessageID: 'msg_alias',
              ordinal: 0,
              text: 'final',
            },
          },
        })
      ).events;
    };
    expect(read('session.text.started', 'session.text.done')).toEqual(
      read('session.text.started', 'session.text.ended')
    );
    expect(read('session.reasoning.started', 'session.reasoning.done')).toEqual(
      read('session.reasoning.started', 'session.reasoning.ended')
    );
    expect(read('session.reasoning.started', 'session.reasoning.done')).toEqual([
      expect.objectContaining({
        type: 'message.part.updated',
        part: expect.objectContaining({
          type: 'reasoning',
          text: 'final',
          time: { start: 10, end: 30 },
        }),
      }),
    ]);
  });

  it.each([false, true])(
    'preserves reasoning duration after a live start or a projected page (%p)',
    projected => {
      const reader = createConversationSourceReader();
      const reasoning = (type: string, created: number) =>
        reader.read(
          wire('conversation.event', {
            sessionID: session.id,
            source: { version: 'v2' },
            event: {
              id: `evt_${type}`,
              type,
              created,
              data: {
                sessionID: session.id,
                assistantMessageID: 'msg_live',
                ordinal: 0,
                text: 'thinking',
              },
            },
          })
        ).events;
      if (projected)
        reader.observeProjected([
          {
            info: {
              id: 'msg_live',
              sessionID: session.id,
              role: 'assistant',
              time: { created: 1 },
            } as MessageInfo,
            parts: [
              {
                id: 'msg_live_000000',
                sessionID: session.id,
                messageID: 'msg_live',
                type: 'reasoning',
                text: 'thinking',
                time: { start: 10 },
              },
            ],
          },
        ]);
      else reasoning('session.reasoning.started', 10);
      expect(reasoning('session.reasoning.ended', 30)).toEqual([
        expect.objectContaining({
          type: 'message.part.updated',
          part: expect.objectContaining({ time: { start: 10, end: 30 } }),
        }),
      ]);
    }
  );

  it('orders live text after a tool by native content position', () => {
    const sourceReader = createConversationSourceReader();
    const read = (type: string, properties: object) =>
      sourceReader.read(wire(type, { sessionID: session.id, source, ...properties })).events;
    const text = (type: string, ordinal: number, data: object = {}) =>
      read('conversation.event', {
        event: {
          id: `evt_${type}_${ordinal}`,
          type,
          data: { sessionID: session.id, assistantMessageID: 'msg_live', ordinal, ...data },
        },
      });
    const partIds = (events: ReturnType<typeof read>) =>
      events.flatMap(event =>
        event.type === 'message.part.updated'
          ? [event.part.id]
          : event.type === 'message.part.delta'
            ? [event.partId]
            : []
      );
    const tool = {
      type: 'tool',
      id: 'call_shell',
      name: 'shell',
      state: { status: 'running', input: { command: 'pwd' } },
    };
    const snapshot = (content: unknown[]) =>
      read('conversation.message.updated', {
        message: { id: 'msg_live', type: 'assistant', time: { created: 2 }, content },
      });

    expect(partIds(text('session.text.started', 0))).toEqual(['msg_live_000000']);
    expect(partIds(snapshot([{ type: 'text', text: 'before' }, tool]))).toEqual([
      'msg_live_000000',
      'msg_live_000001',
    ]);
    // The second text item follows the tool, although its text ordinal is 1.
    expect(partIds(text('session.text.started', 1))).toEqual(['msg_live_000002']);
    expect(partIds(text('session.text.delta', 1, { delta: 'af' }))).toEqual(['msg_live_000002']);
    // A snapshot that already holds the item keeps its identity, so no part is duplicated.
    expect(
      partIds(snapshot([{ type: 'text', text: 'before' }, tool, { type: 'text', text: 'after' }]))
    ).toEqual(['msg_live_000002']);
    expect(partIds(text('session.text.ended', 1, { text: 'after' }))).toEqual(['msg_live_000002']);
    expect(partIds(text('session.reasoning.started', 0))).toEqual(['msg_live_000003']);
  });

  it('emits only changed message info and parts on live v2 updates', () => {
    const reader = createConversationSourceReader();
    const send = (message: unknown) =>
      reader.read(wire('conversation.message.updated', { sessionID: session.id, source, message }))
        .events;
    const base = {
      id: 'msg_incremental',
      type: 'assistant',
      time: { created: 2 },
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
    };
    expect(send(base).filter(event => event.type === 'message.part.updated')).toHaveLength(2);
    expect(send(base)).toEqual([]);

    const changed = {
      ...base,
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second edited' },
      ],
    };
    const delta = send(changed);
    expect(delta).toHaveLength(1);
    expect(delta[0]).toEqual({
      type: 'message.part.updated',
      part: expect.objectContaining({ text: 'second edited' }),
    });

    const grown = {
      ...changed,
      time: { created: 2, completed: 3 },
      content: [...changed.content, { type: 'text', text: 'third' }],
    };
    const final = send(grown);
    expect(final).toHaveLength(2);
    expect(final[0]).toMatchObject({ type: 'message.updated', info: { id: 'msg_incremental' } });
    expect(final[1]).toEqual({
      type: 'message.part.updated',
      part: expect.objectContaining({ text: 'third' }),
    });
  });

  it('invalidates a live-event part so the next snapshot reconciles only that part', () => {
    const reader = createConversationSourceReader();
    const message = {
      id: 'msg_invalidate',
      type: 'assistant',
      time: { created: 2 },
      content: [
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
      ],
    };
    const send = () =>
      reader.read(wire('conversation.message.updated', { sessionID: session.id, source, message }))
        .events;
    expect(send().filter(event => event.type === 'message.part.updated')).toHaveLength(2);
    const live = reader.read(
      wire('conversation.event', {
        sessionID: session.id,
        source: { version: 'v2' },
        event: {
          id: 'evt_text',
          type: 'session.text.ended',
          data: {
            sessionID: session.id,
            assistantMessageID: message.id,
            ordinal: 0,
            text: 'a',
          },
        },
      })
    ).events;
    expect(live[0]).toMatchObject({
      type: 'message.part.updated',
      part: { id: 'msg_invalidate_000000' },
    });
    expect(send()).toEqual([
      {
        type: 'message.part.updated',
        part: expect.objectContaining({ id: 'msg_invalidate_000000', text: 'a' }),
      },
    ]);
  });

  it('falls back to full emission when the per-message emission cache expires', () => {
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const reader = createConversationSourceReader();
      const message = {
        id: 'msg_expiry',
        type: 'assistant',
        time: { created: 2 },
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      };
      const send = () =>
        reader.read(
          wire('conversation.message.updated', { sessionID: session.id, source, message })
        ).events;
      expect(send().filter(event => event.type === 'message.part.updated')).toHaveLength(2);
      expect(send()).toEqual([]);
      now += 60_001;
      const expired = send();
      expect(expired[0]).toMatchObject({ type: 'message.updated', info: { id: 'msg_expiry' } });
      expect(expired.filter(event => event.type === 'message.part.updated')).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps live text positions after a projected page the reader did not snapshot', () => {
    const sourceReader = createConversationSourceReader();
    sourceReader.observeProjected([
      {
        info: {
          id: 'msg_live',
          sessionID: session.id,
          role: 'assistant',
          time: { created: 2 },
        } as MessageInfo,
        parts: [
          {
            id: 'msg_live_000000',
            sessionID: session.id,
            messageID: 'msg_live',
            type: 'text',
            text: 'before',
          },
          {
            id: 'msg_live_000001',
            sessionID: session.id,
            messageID: 'msg_live',
            type: 'tool',
            callID: 'call_shell',
            tool: 'bash',
            state: { status: 'running', input: { command: 'pwd' }, time: { start: 2 } },
          },
        ],
      },
    ]);
    const events = sourceReader.read(
      wire('conversation.event', {
        sessionID: session.id,
        source: { version: 'v2' },
        event: {
          id: 'evt_text_1',
          type: 'session.text.delta',
          data: {
            sessionID: session.id,
            assistantMessageID: 'msg_live',
            ordinal: 1,
            delta: 'af',
          },
        },
      })
    ).events;
    expect(events).toEqual([
      expect.objectContaining({ type: 'message.part.delta', partId: 'msg_live_000002' }),
    ]);
  });

  it('keeps a newer live layout when a projected page of the message is older', () => {
    const sourceReader = createConversationSourceReader();
    const read = (type: string, properties: object) =>
      sourceReader.read(wire(type, { sessionID: session.id, source, ...properties })).events;
    read('conversation.message.updated', {
      message: {
        id: 'msg_live',
        type: 'assistant',
        time: { created: 2 },
        content: [
          { type: 'text', text: 'before' },
          {
            type: 'tool',
            id: 'call_shell',
            name: 'shell',
            state: { status: 'running', input: { command: 'pwd' } },
          },
        ],
      },
    });
    sourceReader.observeProjected([
      {
        info: {
          id: 'msg_live',
          sessionID: session.id,
          role: 'assistant',
          time: { created: 2 },
        } as MessageInfo,
        parts: [
          {
            id: 'msg_live_000000',
            sessionID: session.id,
            messageID: 'msg_live',
            type: 'text',
            text: 'before',
          },
        ],
      },
    ]);
    const events = read('conversation.event', {
      event: {
        id: 'evt_text_1',
        type: 'session.text.started',
        data: { sessionID: session.id, assistantMessageID: 'msg_live', ordinal: 1 },
      },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'message.part.updated',
        part: expect.objectContaining({ id: 'msg_live_000002' }),
      }),
    ]);
  });

  it('rejects mismatched session identities and reports malformed native history entries', () => {
    const sourceReader = createConversationSourceReader();
    const reader = { read: (raw: CloudAgentEvent) => sourceReader.read(raw).events };
    expect(
      reader.read(
        wire('conversation.message.updated', { sessionID: 'ses_other', source, message: assistant })
      )
    ).toEqual([]);
    const display = cloudSessionMessagesPageSchema.parse({
      ...page,
      messages: [{ message: { id: 'invalid' } }, { message: user }],
    });
    expect(display?.omittedItemCount).toBe(1);
    expect(display?.messages).toHaveLength(1);
    expect(() =>
      cloudSessionMessagesPageSchema.parse({ ...page, info: { id: 'ses_other' } })
    ).toThrow('another session');
  });
  it('shows a stopped v2 turn as an interruption and other errors as failures', () => {
    const failed = (type: string) =>
      readKilo2Messages(session, [
        {
          id: `msg_${type}`,
          type: 'assistant',
          time: { created: 2, completed: 3 },
          error: { type, message: 'Assistant request failed' },
        },
      ])[0]?.info;
    expect(failed('aborted')).toMatchObject({ error: { name: 'MessageAbortedError' } });
    expect(failed('provider')).toMatchObject({
      error: { name: 'UnknownError', data: { message: 'Assistant request failed' } },
    });
  });
});

describe('native file result projection', () => {
  it.each(['read', 'mcp__fixture__image', 'shell', 'send_file'])(
    'preserves image/PDF results from %s once as ordinary files',
    name => {
      const message = kilo2MessageSchema.parse({
        id: 'msg_file_results',
        type: 'assistant',
        time: { created: 1, completed: 2 },
        content: [
          {
            type: 'tool',
            id: 'call_files',
            name,
            state: {
              status: 'completed',
              input: { path: 'document.pdf' },
              content: [
                { type: 'text', text: 'document result' },
                {
                  type: 'file',
                  uri: 'data:image/png;base64,AQID',
                  mime: 'image/png',
                  name: 'page.png',
                },
                {
                  type: 'file',
                  uri: 'data:application/pdf;base64,JVBERg==',
                  mime: 'application/pdf',
                  name: 'document.pdf',
                },
              ],
            },
          },
        ],
      });
      const projected = readKilo2Messages(session, [message]);
      expect(projected[0]?.parts[0]).toMatchObject({
        type: 'tool',
        state: {
          status: 'completed',
          output: 'document result',
        },
      });
      const tool = projected[0]?.parts[0];
      if (tool?.type !== 'tool' || tool.state.status !== 'completed') {
        throw new Error('Expected a completed tool result');
      }
      expect(tool.state).not.toHaveProperty('attachments');
      expect(projected[0]?.parts.slice(1)).toMatchObject([
        {
          id: kilo2ToolFileId(message.id, 0, 1),
          type: 'file',
          mime: 'image/png',
          url: 'data:image/png;base64,AQID',
        },
        {
          id: kilo2ToolFileId(message.id, 0, 2),
          type: 'file',
          mime: 'application/pdf',
          url: 'data:application/pdf;base64,JVBERg==',
        },
      ]);
      expect(hasUnresolvedKilo2Assets(message)).toBe(false);
    }
  );

  it('checks inline data URIs before building asset keys or probing asset URLs', () => {
    const userMessage = kilo2MessageSchema.parse({
      id: 'msg_inline_user_file',
      type: 'user',
      time: { created: 1 },
      text: 'inline attachment',
      files: [{ mime: 'image/png', data: 'AQID', source: { type: 'inline' } }],
    });
    const toolMessage = kilo2MessageSchema.parse({
      id: 'msg_inline_tool_file',
      type: 'assistant',
      time: { created: 2, completed: 3 },
      content: [
        {
          type: 'tool',
          id: 'call_inline',
          name: 'read',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'file', uri: 'data:image/png;base64,BAUG', mime: 'image/png' }],
          },
        },
      ],
    });
    let assetLookups = 0;
    const assetURLs = new Proxy<Record<string, string>>(
      {},
      {
        get: () => {
          assetLookups++;
          return undefined;
        },
      }
    );
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      expect(hasUnresolvedKilo2Assets(toolMessage, assetURLs)).toBe(false);
      expect(hasIncompleteKilo2Assets(toolMessage, assetURLs)).toBe(false);
      expect(
        readKilo2Messages(session, [userMessage, toolMessage], { assetURLs }).flatMap(message =>
          message.parts.filter(part => part.type === 'file')
        )
      ).toMatchObject([
        { type: 'file', url: 'data:image/png;base64,AQID' },
        { type: 'file', url: 'data:image/png;base64,BAUG' },
      ]);
      expect(stringify).not.toHaveBeenCalled();
      expect(assetLookups).toBe(0);
    } finally {
      stringify.mockRestore();
    }
  });

  it('keeps failure status while preserving files returned with an error', () => {
    const message = kilo2MessageSchema.parse({
      id: 'msg_error_files',
      type: 'assistant',
      time: { created: 1 },
      content: [
        {
          type: 'tool',
          id: 'call_error',
          name: 'read',
          state: {
            status: 'error',
            input: {},
            error: { type: 'partial', message: 'Partial result' },
            content: [{ type: 'file', uri: 'data:image/png;base64,AQID', mime: 'image/png' }],
          },
        },
      ],
    });
    expect(readKilo2Messages(session, [message])[0]?.parts).toMatchObject([
      { type: 'tool', state: { status: 'error', error: 'Partial result' } },
      {
        type: 'file',
        id: kilo2ToolFileId(message.id, 0, 0),
        mime: 'image/png',
        url: 'data:image/png;base64,AQID',
      },
    ]);
  });

  it('requires resolved private assets without fabricating inline data or using local paths as display URLs', () => {
    const hash = 'a'.repeat(64);
    const message = kilo2MessageSchema.parse({
      id: 'msg_stored_file',
      type: 'user',
      time: { created: 1 },
      text: 'inspect',
      files: [{ mime: 'image/png', uri: `media:${hash}`, source: { type: 'inline' } }],
    });
    const id = kilo2PartId(message.id, 1);
    expect(hasUnresolvedKilo2Assets(message)).toBe(true);
    expect(() => readKilo2Messages(session, [message])).toThrow('authorized asset resolution');
    const assetURLs = {
      [kilo2AssetKey(id, `media:${hash}`, 'image/png')]: 'data:image/png;base64,AQID',
    };
    expect(hasUnresolvedKilo2Assets(message, assetURLs)).toBe(false);
    expect(readKilo2Messages(session, [message], { assetURLs })[0]?.parts[1]).toMatchObject({
      id,
      type: 'file',
      url: 'data:image/png;base64,AQID',
    });
    expect(message.files?.[0]).not.toHaveProperty('data');
    const replaced = kilo2MessageSchema.parse({
      ...message,
      files: [{ mime: 'image/png', uri: `media:${'b'.repeat(64)}`, source: { type: 'inline' } }],
    });
    expect(hasUnresolvedKilo2Assets(replaced, assetURLs)).toBe(true);
    expect(() => readKilo2Messages(session, [replaced], { assetURLs })).toThrow(
      'authorized asset resolution'
    );
    const retyped = kilo2MessageSchema.parse({
      ...message,
      files: [{ mime: 'application/pdf', uri: `media:${hash}`, source: { type: 'inline' } }],
    });
    expect(hasUnresolvedKilo2Assets(retyped, assetURLs)).toBe(true);
    expect(() => readKilo2Messages(session, [retyped], { assetURLs })).toThrow(
      'authorized asset resolution'
    );

    const tool = kilo2MessageSchema.parse({
      id: 'msg_local_file',
      type: 'assistant',
      time: { created: 1 },
      content: [
        {
          type: 'tool',
          id: 'call_local',
          name: 'read',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'file', uri: 'file:///synthetic/private.png', mime: 'image/png' }],
          },
        },
      ],
    });
    expect(hasUnresolvedKilo2Assets(tool)).toBe(true);
    expect(() => readKilo2Messages(session, [tool])).toThrow('authorized asset resolution');
  });
});

it.each(['completed', 'error'])(
  'retains seeded native text positions beside derivative files from %s tools',
  status => {
    const message = kilo2MessageSchema.parse({
      id: 'msg_seeded_error_file',
      type: 'assistant',
      time: { created: 1 },
      content: [
        {
          type: 'tool',
          id: 'call_error',
          name: 'read',
          state: {
            status,
            input: {},
            ...(status === 'error'
              ? { error: { type: 'partial', message: 'Partial result' } }
              : {}),
            content: [{ type: 'file', uri: 'data:image/png;base64,AQID', mime: 'image/png' }],
          },
        },
        { type: 'text', text: 'existing' },
      ],
    });
    const reader = createConversationSourceReader();
    reader.observeProjected(readKilo2Messages(session, [message]));
    const events = reader.read(
      wire('conversation.event', {
        sessionID: session.id,
        source: { version: 'v2' },
        event: {
          id: 'evt_seeded_error_file',
          type: 'session.text.delta',
          data: {
            sessionID: session.id,
            assistantMessageID: message.id,
            ordinal: 0,
            delta: '!',
          },
        },
      })
    ).events;
    expect(events).toEqual([
      expect.objectContaining({ type: 'message.part.delta', partId: kilo2PartId(message.id, 1) }),
    ]);
  }
);

describe('unresolved native attachments degrade at message granularity', () => {
  const unresolvedTool = kilo2MessageSchema.parse({
    id: 'msg_unresolved_file',
    type: 'assistant',
    time: { created: 2, completed: 3 },
    content: [
      { type: 'text', text: 'kept text' },
      {
        type: 'tool',
        id: 'call_unresolved',
        name: 'browser',
        state: {
          status: 'completed',
          input: {},
          content: [
            { type: 'file', uri: 'media:///private/shot.png', mime: 'image/png' },
            { type: 'text', text: 'browser result' },
          ],
        },
      },
    ],
  });

  it('omits only the unresolved message from a history page and keeps its siblings', () => {
    const resolvedSibling = {
      id: 'msg_resolved',
      type: 'assistant',
      time: { created: 4, completed: 5 },
      content: [
        {
          type: 'tool',
          id: 'call_shell',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'pwd' },
            content: [{ type: 'text', text: '/workspace/app' }],
          },
        },
      ],
    };
    const display = cloudSessionMessagesPageSchema.parse({
      ...page,
      messages: [
        { message: user },
        { message: unresolvedTool, parentID: user.id },
        { message: resolvedSibling, parentID: user.id },
      ],
    });
    expect(display?.messages.map(message => message.info.id)).toEqual([
      user.id,
      resolvedSibling.id,
    ]);
    expect(display?.messages.at(-1)?.parts).toHaveLength(1);
    expect(display?.omittedItemCount).toBe(1);
    expect(display?.messages[0].parts[0]).toMatchObject({ type: 'text', text: 'remember this' });
  });

  it('returns no events for a live update holding an unresolved attachment and keeps later events', () => {
    const reader = createConversationSourceReader();
    const first = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: unresolvedTool,
      })
    ).events;
    expect(first).toEqual([]);
    const followup = {
      id: 'msg_after_unresolved',
      type: 'assistant',
      time: { created: 4 },
      content: [{ type: 'text', text: 'next turn' }],
    };
    const second = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: followup,
        parentID: user.id,
      })
    ).events;
    expect(second[0]).toMatchObject({
      type: 'message.updated',
      info: { id: followup.id, parentID: user.id },
    });
    expect(second).toHaveLength(2);
  });

  it('omits a message whose user file is storage-free and keeps its siblings', () => {
    // kilo2MessageSchema rejects a file with neither bytes nor a uri, so the
    // schema-guarded call sites degrade this message like an unresolved attachment.
    const storageFree = {
      id: 'msg_storage_free_file',
      type: 'user',
      time: { created: 2 },
      text: 'attached',
      files: [{ mime: 'image/png', source: { type: 'inline' } }],
    };
    // Raw projection needs no schema: it keeps the text and emits no file part
    // rather than a zero-byte one.
    expect(readKilo2Messages(session, [storageFree as never])[0]?.parts).toMatchObject([
      { id: kilo2PartId(storageFree.id, 0), type: 'text', text: 'attached' },
    ]);
    expect(hasUnresolvedKilo2Assets(storageFree as never)).toBe(false);

    const display = cloudSessionMessagesPageSchema.parse({
      ...page,
      messages: [
        { message: user },
        { message: storageFree, parentID: user.id },
        { message: assistant },
      ],
    });
    expect(display?.messages.map(message => message.info.id)).toEqual([user.id, assistant.id]);
    expect(display?.omittedItemCount).toBe(1);

    const reader = createConversationSourceReader();
    expect(
      reader.read(
        wire('conversation.message.updated', {
          sessionID: session.id,
          source,
          message: storageFree,
        })
      ).events
    ).toEqual([]);
    const followup = {
      id: 'msg_after_storage_free',
      type: 'assistant',
      time: { created: 3 },
      content: [{ type: 'text', text: 'next turn' }],
    };
    const second = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: followup,
        parentID: user.id,
      })
    ).events;
    expect(second[0]).toMatchObject({ type: 'message.updated', info: { id: followup.id } });
  });
});

describe('absolute remote native attachments display without their file part', () => {
  const remoteFileTool = kilo2MessageSchema.parse({
    id: 'msg_remote_file',
    type: 'assistant',
    time: { created: 2, completed: 3 },
    content: [
      { type: 'text', text: 'kept text' },
      {
        type: 'tool',
        id: 'call_remote',
        name: 'read',
        state: {
          status: 'completed',
          input: { path: '/workspace/app' },
          content: [{ type: 'file', uri: 'https://example.test/x.png', mime: 'image/png' }],
        },
      },
    ],
  });

  it('carries the message without its file part in history and in live events', () => {
    // An absolute remote reference is never fetched on purpose, so its file part is
    // withheld while the rest of the message displays. It is neither a recovery gap nor
    // an incomplete transcript: content storage was never expected to provide it.
    expect(hasIncompleteKilo2Assets(remoteFileTool)).toBe(false);
    expect(hasUnresolvedKilo2Assets(remoteFileTool)).toBe(false);

    const display = cloudSessionMessagesPageSchema.parse({
      ...page,
      messages: [{ message: user }, { message: remoteFileTool, parentID: user.id }],
    });
    expect(display?.messages.map(message => message.info.id)).toEqual([user.id, remoteFileTool.id]);
    // The tool call is still shown; only the file it returned is withheld.
    expect(display?.messages[1]?.parts.map(part => part.type)).toEqual(['text', 'tool']);
    expect(display?.omittedItemCount).toBe(0);

    const reader = createConversationSourceReader();
    const events = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: remoteFileTool,
      })
    ).events;
    expect(events[0]).toMatchObject({
      type: 'message.updated',
      info: { id: remoteFileTool.id },
    });
    expect(events.filter(event => event.type === 'message.part.updated')).toHaveLength(2);
    expect(
      events.some(event => event.type === 'message.part.updated' && event.part.type === 'file')
    ).toBe(false);
    expect(JSON.stringify(events)).not.toContain('https://example.test/x.png');

    const followup = {
      id: 'msg_after_remote_file',
      type: 'assistant',
      time: { created: 4 },
      content: [{ type: 'text', text: 'next turn' }],
    };
    const next = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: followup,
        parentID: user.id,
      })
    ).events;
    expect(next[0]).toMatchObject({
      type: 'message.updated',
      info: { id: followup.id, parentID: user.id },
    });
    expect(next).toHaveLength(2);
  });

  it('reports an unmapped media reference as incomplete now and still recoverable', () => {
    // Every recoverable reference is also reported incomplete: a snapshot can still
    // authorize this one, so the message waits on recovery with no display yet.
    const unmappedMediaTool = kilo2MessageSchema.parse({
      id: 'msg_unmapped_media',
      type: 'assistant',
      time: { created: 2, completed: 3 },
      content: [
        {
          type: 'tool',
          id: 'call_media',
          name: 'read',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'file', uri: `media:${'f'.repeat(64)}`, mime: 'image/png' }],
          },
        },
      ],
    });
    expect(hasIncompleteKilo2Assets(unmappedMediaTool)).toBe(true);
    expect(hasUnresolvedKilo2Assets(unmappedMediaTool)).toBe(true);
  });
});

describe('incremental live v2 message projection', () => {
  const send = (
    reader: ReturnType<typeof createConversationSourceReader>,
    message: unknown,
    extra: Record<string, unknown> = {}
  ) =>
    reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message,
        ...extra,
      })
    ).events;

  const mixedMessage = (id: string, length = 24) => ({
    id,
    type: 'assistant',
    time: { created: 2 },
    content: Array.from({ length }, (_, index) => {
      if (index % 4 === 0)
        return {
          type: 'tool',
          id: `call_${index}`,
          name: 'read',
          state: {
            status: 'completed',
            input: { path: `file-${index}` },
            content: [
              { type: 'text', text: `result ${index}` },
              {
                type: 'file',
                uri: `data:image/png;base64,AQ${index % 80}`,
                mime: 'image/png',
                name: `page-${index}.png`,
              },
            ],
          },
        };
      if (index % 4 === 1)
        return {
          type: 'reasoning',
          text: `thinking ${index}`,
          time: { created: 2 + index, completed: 3 + index },
        };
      return { type: 'text', text: `line ${index}` };
    }),
  });

  it('reuses unchanged content items on identical updates and key-order changes', () => {
    const reader = createConversationSourceReader();
    const message = mixedMessage('msg_identical');
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      const first = send(reader, message);
      expect(first[0]).toMatchObject({ type: 'message.updated', info: { id: message.id } });
      expect(first.filter(event => event.type === 'message.part.updated').length).toBeGreaterThan(
        20
      );
      work.mockClear();
      expect(send(reader, message)).toEqual([]);
      expect(work).not.toHaveBeenCalled();
      expect(
        send(reader, {
          ...message,
          content: message.content.map(item => Object.fromEntries(Object.entries(item).reverse())),
        })
      ).toEqual([]);
      expect(work).not.toHaveBeenCalled();
    } finally {
      work.mockRestore();
    }
  });

  it('projects only one changed item in a long mixed message', () => {
    const reader = createConversationSourceReader();
    const message = mixedMessage('msg_single_change');
    send(reader, message);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      work.mockClear();
      const changed = {
        ...message,
        content: message.content.map((item, index) =>
          index === 22 && item.type === 'text' ? { ...item, text: 'changed' } : item
        ),
      };
      const events = send(reader, changed);
      expect(work).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, 22),
            type: 'text',
            text: 'changed',
          }),
        },
      ]);
    } finally {
      work.mockRestore();
    }
  });

  it('projects only appended items and removes absent entries silently', () => {
    const reader = createConversationSourceReader();
    const message = mixedMessage('msg_append_remove');
    send(reader, message);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      work.mockClear();
      const appended = {
        ...message,
        content: [...message.content, { type: 'text', text: 'appended' }],
      };
      const appendedEvents = send(reader, appended);
      expect(work).toHaveBeenCalledTimes(1);
      expect(appendedEvents).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, message.content.length),
            text: 'appended',
          }),
        },
      ]);

      work.mockClear();
      const removed = send(reader, message);
      expect(work).not.toHaveBeenCalled();
      expect(removed).toEqual([]);

      work.mockClear();
      const restored = send(reader, appended);
      expect(work).toHaveBeenCalledTimes(1);
      expect(restored).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, message.content.length),
            text: 'appended',
          }),
        },
      ]);
    } finally {
      work.mockRestore();
    }
  });

  it('reprojects only the changed positions when content is reordered', () => {
    const reader = createConversationSourceReader();
    const message = mixedMessage('msg_reorder');
    send(reader, message);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      work.mockClear();
      const reordered = {
        ...message,
        content: message.content.map((item, index) => {
          if (index === 18) return message.content[19];
          if (index === 19) return message.content[18];
          return item;
        }),
      };
      const events = send(reader, reordered);
      expect(work).toHaveBeenCalledTimes(2);
      expect(events).toHaveLength(2);
      expect(events).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, 18),
            text: 'line 19',
          }),
        },
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, 19),
            text: 'line 18',
          }),
        },
      ]);
    } finally {
      work.mockRestore();
    }
  });

  it('reuses content projections when only message metadata changes', () => {
    const reader = createConversationSourceReader();
    const message = mixedMessage('msg_context', 8);
    send(reader, message);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      work.mockClear();
      const infoChanged = send(reader, { ...message, cost: 42 });
      expect(work).not.toHaveBeenCalled();
      expect(infoChanged).toEqual([
        {
          type: 'message.updated',
          info: expect.objectContaining({ id: message.id, cost: 42 }),
        },
      ]);

      work.mockClear();
      const parentChanged = send(reader, message, { parentID: user.id });
      expect(work).not.toHaveBeenCalled();
      expect(parentChanged).toEqual([
        {
          type: 'message.updated',
          info: expect.objectContaining({ id: message.id, parentID: user.id }),
        },
      ]);

      work.mockClear();
      const alternateSource = {
        version: 'v2' as const,
        session: {
          ...session,
          model: { providerID: 'kilo', id: 'other-model', variant: 'high' },
        },
      };
      const modelChanged = send(reader, message, {
        source: alternateSource,
        parentID: user.id,
      });
      expect(work).not.toHaveBeenCalled();
      expect(modelChanged).toEqual([
        {
          type: 'message.updated',
          info: expect.objectContaining({
            id: message.id,
            modelID: 'other-model',
            variant: 'high',
          }),
        },
      ]);
    } finally {
      work.mockRestore();
    }
  });

  it('reprojects content when an input to item projection changes', () => {
    const reader = createConversationSourceReader();
    const message = mixedMessage('msg_projection_context', 8);
    send(reader, message);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      work.mockClear();
      const timeChanged = send(reader, {
        ...message,
        time: { ...message.time, created: 50 },
      });
      expect(work).toHaveBeenCalledTimes(message.content.length);
      expect(timeChanged).toEqual([
        {
          type: 'message.updated',
          info: expect.objectContaining({
            id: message.id,
            time: expect.objectContaining({ created: 50 }),
          }),
        },
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, 0),
            state: expect.objectContaining({ time: expect.objectContaining({ start: 50 }) }),
          }),
        },
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, 4),
            state: expect.objectContaining({ time: expect.objectContaining({ start: 50 }) }),
          }),
        },
      ]);
    } finally {
      work.mockRestore();
    }
  });

  it('keeps tool-result file identities stable when only attachments change', () => {
    const reader = createConversationSourceReader();
    const content: NonNullable<Kilo2Message['content']> = [
      { type: 'text', text: 'before' },
      {
        type: 'tool',
        id: 'call_read',
        name: 'read',
        state: {
          status: 'completed',
          input: { path: 'page.png' },
          content: [
            { type: 'text', text: 'result' },
            {
              type: 'file',
              uri: 'data:image/png;base64,AQID',
              mime: 'image/png',
              name: 'page.png',
            },
          ],
        },
      },
      { type: 'text', text: 'after' },
    ];
    const message: Kilo2Message = {
      id: 'msg_tool_files',
      type: 'assistant',
      time: { created: 2 },
      content,
    };
    const fileId = kilo2ToolFileId(message.id, 1, 1);
    const first = send(reader, message);
    expect(first.filter(event => event.type === 'message.part.updated')).toHaveLength(4);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      work.mockClear();
      const editedContent = content.map((item, index) =>
        index === 0 ? { ...item, text: 'before edited' } : item
      );
      const textChanged = send(reader, {
        ...message,
        content: editedContent,
      });
      expect(work).toHaveBeenCalledTimes(1);
      expect(textChanged).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({ id: kilo2PartId(message.id, 0), text: 'before edited' }),
        },
      ]);

      work.mockClear();
      const fileChanged = send(reader, {
        ...message,
        content: editedContent.map((item, index) => {
          if (index !== 1 || !item.state) return item;
          return {
            ...item,
            state: {
              ...item.state,
              content: [
                { type: 'text', text: 'result' },
                {
                  type: 'file',
                  uri: 'data:image/png;base64,BAUG',
                  mime: 'image/png',
                  name: 'page-updated.png',
                },
              ],
            },
          };
        }),
      });
      expect(work).toHaveBeenCalledTimes(1);
      expect(fileChanged).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: fileId,
            type: 'file',
            url: 'data:image/png;base64,BAUG',
            filename: 'page-updated.png',
          }),
        },
      ]);

      work.mockClear();
      const fileRemoved = send(reader, {
        ...message,
        content: editedContent.map((item, index) => {
          if (index !== 1 || !item.state) return item;
          return {
            ...item,
            state: {
              ...item.state,
              content: [{ type: 'text', text: 'result' }],
            },
          };
        }),
      });
      expect(work).toHaveBeenCalledTimes(1);
      expect(fileRemoved).toEqual([]);
    } finally {
      work.mockRestore();
    }
  });

  it('keeps compaction content identities and reconciles state and summary changes', () => {
    const reader = createConversationSourceReader();
    const message = {
      id: 'msg_compaction_incremental',
      type: 'compaction',
      time: { created: 2, completed: 3 },
      reason: 'auto',
      summary: 'first summary',
      content: [
        { type: 'text', text: 'summary body' },
        {
          type: 'tool',
          id: 'call_compact',
          name: 'read',
          state: { status: 'completed', input: { path: 'a' }, content: [] },
        },
        { type: 'text', text: 'tail' },
      ],
    };
    const first = send(reader, message);
    expect(
      first.flatMap(event => (event.type === 'message.part.updated' ? [event.part.id] : []))
    ).toEqual([
      kilo2PartId(message.id, 0),
      kilo2SummaryPartId(message.id),
      kilo2PartId(message.id, 1),
      kilo2PartId(message.id, 2),
      kilo2PartId(message.id, 3),
    ]);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      work.mockClear();
      const tailEdited = {
        ...message,
        content: message.content.map((item, index) =>
          index === 2 ? { ...item, text: 'tail edited' } : item
        ),
      };
      const tailChanged = send(reader, tailEdited);
      expect(work).toHaveBeenCalledTimes(1);
      expect(tailChanged).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, 3),
            text: 'tail edited',
          }),
        },
      ]);

      work.mockClear();
      const summaryChanged = send(reader, { ...tailEdited, summary: 'second summary' });
      expect(work).toHaveBeenCalledTimes(message.content.length);
      expect(summaryChanged).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2SummaryPartId(message.id),
            text: 'second summary',
          }),
        },
      ]);

      work.mockClear();
      const failed = send(reader, {
        ...tailEdited,
        summary: 'second summary',
        status: 'failed',
      });
      expect(work).toHaveBeenCalledTimes(message.content.length);
      expect(failed).toEqual([
        {
          type: 'message.updated',
          info: expect.objectContaining({
            id: message.id,
            error: expect.objectContaining({ name: 'UnknownError' }),
          }),
        },
      ]);

      work.mockClear();
      const recovered = send(reader, { ...tailEdited, summary: 'second summary' });
      expect(work).toHaveBeenCalledTimes(message.content.length);
      expect(recovered).toEqual([
        { type: 'message.updated', info: expect.objectContaining({ id: message.id }) },
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2SummaryPartId(message.id),
            text: 'second summary',
          }),
        },
      ]);
      expect(recovered[0]).not.toHaveProperty('info.error');
    } finally {
      work.mockRestore();
    }
  });

  it('invalidates a streamed part without reprojecting unchanged content', () => {
    const reader = createConversationSourceReader();
    const message = mixedMessage('msg_live_invalidation', 6);
    send(reader, message);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      const live = reader.read(
        wire('conversation.event', {
          sessionID: session.id,
          source: { version: 'v2' },
          event: {
            id: 'evt_text',
            type: 'session.text.ended',
            data: {
              sessionID: session.id,
              assistantMessageID: message.id,
              ordinal: 0,
              text: 'line 2',
            },
          },
        })
      ).events;
      expect(live).toEqual([
        expect.objectContaining({
          type: 'message.part.updated',
          part: expect.objectContaining({ id: kilo2PartId(message.id, 2) }),
        }),
      ]);

      work.mockClear();
      const next = send(reader, message);
      expect(work).not.toHaveBeenCalled();
      expect(next).toEqual([
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId(message.id, 2),
            text: 'line 2',
          }),
        },
      ]);
    } finally {
      work.mockRestore();
    }
  });

  it('does not replace the last successful projection with unresolved or failed updates', () => {
    const reader = createConversationSourceReader();
    const message = {
      id: 'msg_unresolved_preserves',
      type: 'assistant',
      time: { created: 2 },
      content: [
        { type: 'text', text: 'stable' },
        {
          type: 'tool',
          id: 'call_unresolved_preserves',
          name: 'browser',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'text', text: 'result' }],
          },
        },
      ],
    };
    send(reader, message);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      work.mockClear();
      const unresolved = {
        ...message,
        content: [
          { type: 'text', text: 'changed but unresolved' },
          {
            type: 'tool',
            id: 'call_unresolved_preserves',
            name: 'browser',
            state: {
              status: 'completed',
              input: {},
              content: [
                {
                  type: 'file',
                  uri: `media:${'c'.repeat(64)}`,
                  mime: 'image/png',
                },
              ],
            },
          },
        ],
      };
      expect(send(reader, unresolved)).toEqual([]);
      expect(work).not.toHaveBeenCalled();

      work.mockImplementationOnce(() => {
        throw new Error('projection failed');
      });
      const broken = {
        ...message,
        content: [{ type: 'text', text: 'stable edited' }, message.content[1]],
      };
      expect(send(reader, broken)).toEqual([]);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(message.id), expect.any(Error));

      work.mockClear();
      expect(send(reader, message)).toEqual([]);
      expect(work).not.toHaveBeenCalled();
    } finally {
      work.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('falls back to full projection on cache expiry and eviction', () => {
    let now = 200_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      const reader = createConversationSourceReader();
      const message = mixedMessage('msg_expiry_work', 5);
      const initial = send(reader, message);
      const initialPartCount = initial.filter(
        event => event.type === 'message.part.updated'
      ).length;
      work.mockClear();
      now += 60_001;
      const expired = send(reader, message);
      expect(work).toHaveBeenCalledTimes(message.content.length);
      expect(expired[0]).toMatchObject({ type: 'message.updated', info: { id: message.id } });
      expect(expired.filter(event => event.type === 'message.part.updated')).toHaveLength(
        initialPartCount
      );

      const evictionReader = createConversationSourceReader();
      for (let index = 0; index <= 2048; index += 1) {
        send(evictionReader, {
          id: `msg_eviction_${index}`,
          type: 'assistant',
          time: { created: 2 },
          content: [{ type: 'text', text: `item ${index}` }],
        });
      }
      work.mockClear();
      const evicted = send(evictionReader, {
        id: 'msg_eviction_0',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'item 0' }],
      });
      expect(work).toHaveBeenCalledTimes(1);
      expect(evicted).toEqual([
        { type: 'message.updated', info: expect.objectContaining({ id: 'msg_eviction_0' }) },
        {
          type: 'message.part.updated',
          part: expect.objectContaining({
            id: kilo2PartId('msg_eviction_0', 0),
            text: 'item 0',
          }),
        },
      ]);
    } finally {
      work.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('falls back to full projection for oversized messages', () => {
    const reader = createConversationSourceReader();
    const content = Array.from({ length: NATIVE_MESSAGE_MAX_PARTS + 1 }, () => ({
      type: 'noop',
    }));
    const message = {
      id: 'msg_oversized',
      type: 'assistant',
      time: { created: 2 },
      content,
    };
    const work = jest.spyOn(kilo2Projection, 'projectContentItem');
    try {
      const first = send(reader, message);
      expect(work).toHaveBeenCalledTimes(content.length);
      expect(first).toEqual([
        { type: 'message.updated', info: expect.objectContaining({ id: message.id }) },
      ]);

      work.mockClear();
      expect(send(reader, message)).toEqual([]);
      expect(work).toHaveBeenCalledTimes(content.length);
    } finally {
      work.mockRestore();
    }
  });
});

describe('native display part-id grammar', () => {
  it.each([
    ['msg_answer_000003', 3],
    ['msg_answer_000003_summary', 3],
    ['msg_answer_000003_file_2', 3],
  ])('decodes %s to position %i', (partId, expected) => {
    expect(kilo2PartPosition('msg_answer', partId)).toBe(expected);
  });

  it.each([
    'msg_answer_00003',
    'msg_answer_000003_other',
    'msg_answer_000003_file_',
    'msg_other_000003',
  ])('rejects %s', partId => {
    expect(kilo2PartPosition('msg_answer', partId)).toBeUndefined();
  });

  it('writes ids with the canonical six-digit position and suffixes', () => {
    expect(kilo2PartId('msg_answer', 3)).toBe('msg_answer_000003');
    expect(kilo2SummaryPartId('msg_answer')).toBe('msg_answer_000000_summary');
    expect(kilo2PartFileId('msg_answer', 3, 2)).toBe('msg_answer_000003_file_2');
  });
});
