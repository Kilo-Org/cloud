import type { AssistantMessage } from '@/types/opencode';
import type { Part, StoredMessage, TextPart, ToolPart } from '@/components/cloud-agent-next/types';
import {
  groupAssistantParts,
  groupConsecutiveAssistantMessages,
  summarizeAgentWork,
  toSharedTranscriptMessages,
} from './shared-transcript';

function userMessage(id: string, parts: unknown[]) {
  return {
    info: {
      id,
      sessionID: 'ses_test',
      role: 'user',
      time: { created: 1_700_000_000_000 },
      agent: 'build',
      model: { providerID: 'anthropic', modelID: 'claude' },
    },
    parts,
  };
}

function assistantMessage(id: string, parts: unknown[]) {
  return {
    info: {
      id,
      sessionID: 'ses_test',
      role: 'assistant',
      time: { created: 1_700_000_000_001 },
      parentID: '',
      modelID: 'claude',
      providerID: 'anthropic',
      mode: 'build',
      agent: 'build',
      path: { cwd: '/workspace', root: '/workspace' },
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    },
    parts,
  };
}

function textPart(messageID: string, id: string, text: string) {
  return { id, sessionID: 'ses_test', messageID, type: 'text', text };
}

function makeTextPart(id: string, text: string): TextPart {
  return {
    id,
    sessionID: 'ses_1',
    messageID: 'msg_1',
    type: 'text',
    text,
  };
}

function makeReasoningPart(id: string, text: string, durationMs = 4000): Part {
  return {
    id,
    sessionID: 'ses_1',
    messageID: 'msg_1',
    type: 'reasoning',
    text,
    time: { start: 1, end: 1 + durationMs },
  };
}

function makeToolPart(id: string, tool: string, durationMs = 2000): ToolPart {
  return {
    id,
    sessionID: 'ses_1',
    messageID: 'msg_1',
    type: 'tool',
    callID: `call_${id}`,
    tool,
    state: {
      status: 'completed',
      input: { filePath: 'src/app.ts' },
      output: 'ok',
      title: tool,
      metadata: {},
      time: { start: 10, end: 10 + durationMs },
    },
  };
}

function makeStepStart(id: string): Part {
  return {
    id,
    sessionID: 'ses_1',
    messageID: 'msg_1',
    type: 'step-start',
  };
}

describe('toSharedTranscriptMessages', () => {
  it('keeps user and assistant messages that have a created timestamp', () => {
    const messages = [
      userMessage('msg_1', [textPart('msg_1', 'prt_1', 'hello')]),
      assistantMessage('msg_2', [textPart('msg_2', 'prt_2', 'world')]),
    ];

    expect(toSharedTranscriptMessages(messages)).toHaveLength(2);
  });

  it('sorts messages by id so ingest order matches the session viewers', () => {
    const messages = [
      assistantMessage('msg_01b7fa18c001cFOIstYxPGt15e', [
        textPart('msg_01b7fa18c001cFOIstYxPGt15e', 'prt_2', 'second'),
      ]),
      userMessage('msg_01b7f4849000FKpn0X20lnhq7c', [
        textPart('msg_01b7f4849000FKpn0X20lnhq7c', 'prt_1', 'first'),
      ]),
    ];

    expect(toSharedTranscriptMessages(messages).map(message => message.info.id)).toEqual([
      'msg_01b7f4849000FKpn0X20lnhq7c',
      'msg_01b7fa18c001cFOIstYxPGt15e',
    ]);
  });

  it('drops messages without a role or created timestamp', () => {
    const messages = [
      { info: { id: 'no_role' }, parts: [{ id: 'prt_1' }] },
      {
        info: { ...userMessage('msg_2', []).info, role: 'system' },
        parts: [{ id: 'prt_2' }],
      },
      { info: { id: 'msg_3', role: 'user' }, parts: [{ id: 'prt_3' }] },
    ];

    expect(toSharedTranscriptMessages(messages)).toEqual([]);
  });

  it('fills persisted part sessionID and drops unreadable parts through the shared transcript entrypoint', () => {
    const persistedPart = { id: 'prt_1', messageID: 'msg_1', type: 'text', text: 'hello' };
    const unreadablePart = { id: 'prt_2', messageID: 'msg_1', type: 'future-part-kind' };

    const messages = toSharedTranscriptMessages([
      userMessage('msg_1', [persistedPart, unreadablePart]),
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.parts).toEqual([{ ...persistedPart, sessionID: 'ses_test' }]);
  });
});

describe('groupAssistantParts', () => {
  it('collapses consecutive agent-work parts around chat text', () => {
    const segments = groupAssistantParts([
      makeReasoningPart('r1', 'thinking'),
      makeToolPart('t1', 'read'),
      makeStepStart('s1'),
      makeTextPart('txt1', 'Here is the result.'),
      makeToolPart('t2', 'edit'),
    ]);

    expect(segments).toEqual([
      {
        type: 'agent-work',
        parts: [expect.objectContaining({ id: 'r1' }), expect.objectContaining({ id: 't1' })],
        summary: expect.stringContaining('1 tool call'),
      },
      {
        type: 'chat',
        parts: [expect.objectContaining({ id: 'txt1' })],
      },
      {
        type: 'agent-work',
        parts: [expect.objectContaining({ id: 't2' })],
        summary: expect.stringContaining('1 tool call'),
      },
    ]);
  });

  it('hides synthetic snapshot-init progress text', () => {
    const snapshotPart: Part = {
      ...makeTextPart('snap', '⠦ Initializing snapshot…'),
      synthetic: true,
    };
    const segments = groupAssistantParts([
      snapshotPart,
      makeStepStart('s1'),
      makeTextPart('txt1', 'Hello! Here are the files.'),
    ]);

    expect(segments).toEqual([
      {
        type: 'chat',
        parts: [expect.objectContaining({ id: 'txt1' })],
      },
    ]);
  });

  it('keeps failed tools inside the work group in live mode', () => {
    const failedTool: ToolPart = {
      ...makeToolPart('failed', 'bash'),
      state: { status: 'error', input: {}, error: 'Command failed', time: { start: 1, end: 2 } },
    };
    const parts = [
      makeReasoningPart('reasoning', 'Checking the code'),
      makeToolPart('read', 'read'),
      failedTool,
      makeToolPart('retry', 'bash'),
    ];

    expect(groupAssistantParts([...parts, makeTextPart('answer', 'Done.')], 'live')).toEqual([
      { type: 'agent-work', parts, summary: expect.stringContaining('3 tool calls · 1 failed') },
      { type: 'chat', parts: [expect.objectContaining({ id: 'answer' })] },
    ]);
  });

  it('keeps files a tool returned beside that tool, and other files in chat', () => {
    const file = (id: string): Part => ({
      id,
      sessionID: 'ses_1',
      messageID: 'msg_1',
      type: 'file',
      mime: 'image/png',
      url: '',
      filename: `/tmp/${id}.png`,
    });
    const failedTool: ToolPart = {
      ...makeToolPart('t3', 'bash'),
      state: { status: 'error', input: {}, error: 'failed', time: { start: 1, end: 2 } },
    };
    const segments = groupAssistantParts(
      [
        makeToolPart('t1', 'read'),
        file('t1_file_0'),
        makeToolPart('t2', 'read'),
        file('t2_file_0'),
        failedTool,
        file('t3_file_0'),
        file('attachment'),
      ],
      'live'
    );

    expect(segments.map(segment => [segment.type, segment.parts.map(part => part.id)])).toEqual([
      ['agent-work', ['t1', 't1_file_0', 't2', 't2_file_0', 't3', 't3_file_0']],
      ['chat', ['attachment']],
    ]);
    expect(segments[0]).toMatchObject({ summary: expect.stringContaining('3 tool calls') });
  });

  it('hides empty reasoning and internal plan tools', () => {
    const planTool: ToolPart = {
      ...makeToolPart('plan', 'plan_enter'),
      tool: 'plan_enter',
    };
    const segments = groupAssistantParts([
      makeReasoningPart('empty', '   '),
      planTool,
      makeTextPart('txt1', 'Done.'),
    ]);

    expect(segments).toEqual([
      {
        type: 'chat',
        parts: [expect.objectContaining({ id: 'txt1' })],
      },
    ]);
  });
});

describe('groupConsecutiveAssistantMessages', () => {
  it('merges consecutive assistant messages into one turn', () => {
    const user: StoredMessage = {
      info: {
        id: 'user_1',
        sessionID: 'ses_1',
        role: 'user',
        time: { created: 1 },
        agent: 'build',
        model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      },
      parts: [makeTextPart('u1', 'look around')],
    };
    const firstInfo: AssistantMessage = {
      id: 'assistant_1',
      sessionID: 'ses_1',
      role: 'assistant',
      time: { created: 2, completed: 3 },
      parentID: 'user_1',
      modelID: 'test-model',
      providerID: 'test-provider',
      mode: 'code',
      agent: 'test-agent',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const firstAssistant: StoredMessage = {
      info: firstInfo,
      parts: [makeToolPart('t1', 'read')],
    };
    const secondAssistant: StoredMessage = {
      ...firstAssistant,
      info: { ...firstInfo, id: 'assistant_2', time: { created: 4, completed: 5 } },
      parts: [makeToolPart('t2', 'grep')],
    };

    expect(groupConsecutiveAssistantMessages([user, firstAssistant, secondAssistant])).toEqual([
      [user],
      [firstAssistant, secondAssistant],
    ]);
  });
});

describe('summarizeAgentWork', () => {
  it('prefers a worked duration and tool count', () => {
    expect(
      summarizeAgentWork([makeToolPart('t1', 'read', 1500), makeToolPart('t2', 'edit', 2500)])
    ).toBe('Worked for 4s · 2 tool calls');
  });

  it.each([false, true])('counts failed tools in the summary (working=%s)', working => {
    const failedTool: ToolPart = {
      ...makeToolPart('failed', 'bash'),
      state: { status: 'error', input: {}, error: 'Command failed', time: { start: 1, end: 2001 } },
    };

    expect(summarizeAgentWork([failedTool], working)).toBe(
      `${working ? 'Working' : 'Worked for 2s'} · 1 tool call · 1 failed`
    );
    expect(
      summarizeAgentWork(
        [failedTool, { ...failedTool, id: 'failed-again' }, makeToolPart('read', 'read')],
        working
      )
    ).toContain('3 tool calls · 2 failed');
  });

  it('does not count passive notices as tool calls', () => {
    const notice: ToolPart = {
      ...makeToolPart('n1', 'agent_notice', 0),
      state: {
        status: 'completed',
        input: {},
        output: 'ok',
        title: 'Agent notice',
        metadata: {
          backgroundResult: {
            kind: 'notice',
            state: 'completed',
            outcome: 'unknown',
            description: 'Loaded services/AGENTS.md',
            output: 'ok',
          },
        },
        time: { start: 10, end: 10 },
      },
    };

    expect(summarizeAgentWork([notice])).toBe('Agent work');
    expect(summarizeAgentWork([makeToolPart('t1', 'read', 1500), notice])).toBe(
      'Worked for 2s · 1 tool call'
    );
  });

  it('falls back to Agent work when there is nothing to summarize', () => {
    expect(summarizeAgentWork([])).toBe('Agent work');
  });
});

describe('shared transcript message shape', () => {
  it('preserves StoredMessage identity for the renderer', () => {
    const message: StoredMessage = {
      info: {
        id: 'msg_1',
        sessionID: 'ses_1',
        role: 'user',
        time: { created: 1 },
        agent: 'build',
        model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
      },
      parts: [makeTextPart('prt_p1', 'hello')],
    };

    expect(toSharedTranscriptMessages([message])).toEqual([message]);
  });
});
