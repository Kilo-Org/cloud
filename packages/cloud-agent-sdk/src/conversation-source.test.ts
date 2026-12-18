import { createConversationSourceReader } from './conversation-source';
import { cloudSessionMessagesPageSchema, cloudSessionMessagesPageWireSchema } from './schemas';
import type { CloudAgentEvent } from './cloud-conversation-schemas';
import type { MessageInfo } from './types';
import {
  hasIncompleteKilo2Assets,
  hasUnresolvedKilo2Assets,
  isCompactionSummaryPart,
  kilo2AssetKey,
  kilo2ToolFileId,
  readKilo2Messages,
} from './kilo2-source-messages';
import { kilo2MessageSchema, kilo2PartId } from '@kilocode/session-ingest-contracts';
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
    expect(completed).toEqual([
      { type: 'message.updated', info: restored.info },
      { type: 'message.part.updated', part: restored.parts[1] },
    ]);
    const partsById = new Map<string, (typeof restored.parts)[number]>();
    for (const event of [...running, ...completed]) {
      if (event.type === 'message.part.updated') partsById.set(event.part.id, event.part);
    }
    expect([...partsById.values()].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      restored.parts
    );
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
            data: { sessionID: session.id, assistantMessageID: message.id, ordinal: 0 },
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
    // A snapshot that already holds the item keeps its identity, so only the new part is emitted.
    expect(
      partIds(snapshot([{ type: 'text', text: 'before' }, tool, { type: 'text', text: 'after' }]))
    ).toEqual(['msg_live_000002']);
    expect(partIds(text('session.text.ended', 1, { text: 'after' }))).toEqual(['msg_live_000002']);
    expect(partIds(text('session.reasoning.started', 0))).toEqual(['msg_live_000003']);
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

describe('live v2 update diffing', () => {
  const liveMessage = (id: string, content: unknown[]) => ({
    id,
    type: 'assistant',
    time: { created: 2 },
    content,
  });

  it('emits each new part once across a growing message and skips unchanged info', () => {
    const reader = createConversationSourceReader();
    const parts = 40;
    let partEvents = 0;
    let infoEvents = 0;
    for (let index = 1; index <= parts; index += 1) {
      const content = Array.from({ length: index }, (_, item) => ({
        type: 'text',
        text: `part-${item}`,
      }));
      const events = reader.read(
        wire('conversation.message.updated', {
          sessionID: session.id,
          source,
          message: liveMessage('msg_growing', content),
        })
      ).events;
      for (const event of events) {
        if (event.type === 'message.part.updated') partEvents += 1;
        if (event.type === 'message.updated') infoEvents += 1;
      }
      if (index > 1) {
        expect(events).toEqual([
          expect.objectContaining({
            type: 'message.part.updated',
            part: expect.objectContaining({ id: kilo2PartId('msg_growing', index - 1) }),
          }),
        ]);
      }
    }
    expect(partEvents).toBe(parts);
    expect(infoEvents).toBe(1);
  });

  it('re-emits a part mutated by a live event and deduplicates identical replays', () => {
    const reader = createConversationSourceReader();
    const message = liveMessage('msg_live_part', [{ type: 'text', text: 'hello' }]);
    const snapshot = () =>
      reader.read(wire('conversation.message.updated', { sessionID: session.id, source, message }))
        .events;

    expect(snapshot()).toHaveLength(2);
    expect(snapshot()).toEqual([]);

    reader.read(
      wire('conversation.event', {
        sessionID: session.id,
        source: { version: 'v2' },
        event: {
          id: 'evt_text_delta',
          type: 'session.text.delta',
          data: {
            sessionID: session.id,
            assistantMessageID: 'msg_live_part',
            ordinal: 0,
            delta: '!',
          },
        },
      })
    );
    expect(snapshot()).toEqual([
      expect.objectContaining({
        type: 'message.part.updated',
        part: expect.objectContaining({ id: kilo2PartId('msg_live_part', 0), text: 'hello' }),
      }),
    ]);
    expect(snapshot()).toEqual([]);
  });

  it('refreshes emitted state recency when a live event invalidates a part', () => {
    let clock = 0;
    const reader = createConversationSourceReader({ now: () => clock });
    const message = liveMessage('msg_live_refresh', [{ type: 'text', text: 'hello' }]);
    const snapshot = () =>
      reader.read(wire('conversation.message.updated', { sessionID: session.id, source, message }))
        .events;

    expect(snapshot()).toHaveLength(2);
    clock += 4 * 60 * 1000;
    reader.read(
      wire('conversation.event', {
        sessionID: session.id,
        source: { version: 'v2' },
        event: {
          id: 'evt_text_delta',
          type: 'session.text.delta',
          data: {
            sessionID: session.id,
            assistantMessageID: 'msg_live_refresh',
            ordinal: 0,
            delta: '!',
          },
        },
      })
    );
    // The live event refreshed the entry's recency, so the snapshot is still
    // within its TTL and re-emits only the invalidated part, not the info row.
    clock += 2 * 60 * 1000;
    expect(snapshot()).toEqual([
      expect.objectContaining({
        type: 'message.part.updated',
        part: expect.objectContaining({ id: kilo2PartId('msg_live_refresh', 0) }),
      }),
    ]);
  });

  it('sweeps expired emitted state entries when another message updates', () => {
    let clock = 0;
    const reader = createConversationSourceReader({ now: () => clock });
    const messageA = liveMessage('msg_sweep_a', [{ type: 'text', text: 'a' }]);
    const messageB = liveMessage('msg_sweep_b', [{ type: 'text', text: 'b' }]);
    const snapshot = (message: ReturnType<typeof liveMessage>) =>
      reader.read(wire('conversation.message.updated', { sessionID: session.id, source, message }))
        .events;

    expect(snapshot(messageA)).toHaveLength(2);
    clock = 4 * 60 * 1000;
    expect(snapshot(messageB)).toHaveLength(2);
    clock = 5 * 60 * 1000;
    // Writing B sweeps A, whose entry expired while it was untouched.
    expect(snapshot(messageB)).toEqual([]);
    // Rewind the fake clock so a lazy TTL check on A would consider its old
    // entry live; only the eager sweep can make A re-emit.
    clock = 60 * 1000;
    expect(snapshot(messageA)).toHaveLength(2);
  });

  it('expires emitted state after the TTL and on explicit invalidation', () => {
    let clock = 0;
    const reader = createConversationSourceReader({ now: () => clock });
    const message = liveMessage('msg_ttl', [{ type: 'text', text: 'same' }]);
    const snapshot = () =>
      reader.read(wire('conversation.message.updated', { sessionID: session.id, source, message }))
        .events;

    expect(snapshot()).toHaveLength(2);
    clock += 4 * 60 * 1000;
    expect(snapshot()).toEqual([]);
    clock += 6 * 60 * 1000;
    expect(snapshot()).toHaveLength(2);

    reader.invalidate();
    expect(snapshot()).toHaveLength(2);
    reader.observeProjected([
      {
        info: {
          id: 'msg_ttl',
          sessionID: session.id,
          role: 'assistant',
          time: { created: 2 },
        } as MessageInfo,
        parts: [
          {
            id: kilo2PartId('msg_ttl', 0),
            sessionID: session.id,
            messageID: 'msg_ttl',
            type: 'text',
            text: 'same',
          },
        ],
      },
    ]);
    expect(snapshot()).toHaveLength(2);
  });

  it('evicts the oldest message state once the bound is exceeded', () => {
    const reader = createConversationSourceReader();
    let lastId = '';
    for (let index = 0; index < 2049; index += 1) {
      const id = `msg_bounded_${index}`;
      lastId = id;
      reader.read(
        wire('conversation.message.updated', {
          sessionID: session.id,
          source,
          message: liveMessage(id, [{ type: 'text', text: 'x' }]),
        })
      );
    }
    const oldest = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: liveMessage('msg_bounded_0', [{ type: 'text', text: 'x' }]),
      })
    ).events;
    expect(oldest).toHaveLength(2);
    const newest = reader.read(
      wire('conversation.message.updated', {
        sessionID: session.id,
        source,
        message: liveMessage(lastId, [{ type: 'text', text: 'x' }]),
      })
    ).events;
    expect(newest).toEqual([]);
  });
});
