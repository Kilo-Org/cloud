import type { MessagePartState } from '@assistant-ui/react';
import type { PreparationAttempt, SessionCommit } from '@kilocode/cloud-agent-sdk';
import type { AssistantMessage } from '@/types/opencode';
import type { Part, StoredMessage, ToolPart, TextPart } from '../types';
import { groupConversationMessages } from '../message-presentation';
import { findCloudPartPresentation } from './cloud-presentation-context';
import { createCloudMessageProjector } from './message-projection';
import { cloudRuntimeGates, type CloudProjectionInput } from './presentation-types';

function assistant(
  id: string,
  overrides: Partial<AssistantMessage> = {},
  parts: Part[] = []
): StoredMessage & { info: AssistantMessage } {
  return {
    info: {
      id,
      role: 'assistant',
      sessionID: 'ses-fixture',
      parentID: 'user-1',
      time: { created: 1, completed: 2 },
      modelID: 'fixture',
      providerID: 'fixture',
      mode: 'code',
      agent: 'code',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      ...overrides,
    },
    parts,
  };
}
function text(id: string, messageID: string, value = id): TextPart {
  return { type: 'text', id, sessionID: 'ses-fixture', messageID, text: value };
}
function tool(status: ToolPart['state']['status']): ToolPart {
  const input = { nested: { paths: ['a.ts', 'b.ts'] } };
  return {
    id: 'part-tool',
    type: 'tool',
    sessionID: 'ses-fixture',
    messageID: 'a',
    callID: 'original-call',
    tool: 'unknown_mcp',
    state:
      status === 'completed'
        ? {
            status,
            input,
            output: 'result',
            metadata: { structured: { rows: [1, 2] } },
            title: 'Tool',
            time: { start: 1, end: 2 },
          }
        : status === 'error'
          ? { status, input, error: 'failed', time: { start: 1, end: 2 } }
          : status === 'pending'
            ? { status, input, raw: '{"nested":' }
            : { status, input, time: { start: 1 } },
  };
}

describe('Cloud message projection', () => {
  it('preserves Cloud grouping, source anchors, order and timestamps without mutating sources', () => {
    const a = assistant('a', {}, [text('p1', 'a')]);
    const b = assistant('b', { time: { created: 3, completed: 4 } }, [text('p2', 'b')]);
    Object.freeze(a.parts);
    Object.freeze(a);
    const [row] = createCloudMessageProjector()({ messages: [a, b], isStreaming: false });
    expect(row.message.id).toBe('a');
    expect(row.message.createdAt).toEqual(new Date(3));
    expect(row.presentation.messageIds).toEqual(['a', 'b']);
    expect(row.presentation.parts.map(part => [part.id, part.messageId])).toEqual([
      ['p1', 'a'],
      ['p2', 'b'],
    ]);
    expect(row.presentation.sources).toEqual([a, b]);
    expect(row.presentation.visibleParts).toEqual([a.parts[0], b.parts[0]]);
    expect(row.presentation.visibleParts[0]).toBe(a.parts[0]);
    expect(a.parts).toHaveLength(1);
  });

  it('exposes source parts as visibleParts for user messages', () => {
    const prompt: StoredMessage = {
      info: {
        id: 'user-1',
        role: 'user',
        sessionID: 'ses-fixture',
        time: { created: 1 },
        agent: 'code',
        model: { providerID: 'fixture', modelID: 'fixture' },
      },
      parts: [
        { id: 'step', type: 'step-start', sessionID: 'ses-fixture', messageID: 'user-1' },
        text('whitespace', 'user-1', '  \n\t '),
        text('prompt-part', 'user-1', '  Keep surrounding spaces  '),
      ],
    };
    const [row] = createCloudMessageProjector()({
      messages: [prompt],
      isStreaming: false,
    });

    expect(row.presentation.visibleParts).toEqual(prompt.parts);
    row.presentation.visibleParts.forEach((part, index) => expect(part).toBe(prompt.parts[index]));
    expect(row.message.content).toHaveLength(3);
    expect(row.message.content[0]).toEqual({
      type: 'data',
      id: 'step',
      name: 'cloud-part',
      data: prompt.parts[0],
    });
    expect(row.message.content[1]).toMatchObject({ type: 'text', text: '  \n\t ' });
    expect(row.message.content[2]).toMatchObject({
      type: 'text',
      text: '  Keep surrounding spaces  ',
    });
  });

  it('retains stable rows and parts during streaming, and invalidates only changed metadata', () => {
    const project = createCloudMessageProjector();
    const a = assistant('a', {}, [text('p1', 'a')]);
    const prompt: StoredMessage = {
      info: {
        id: 'user-2',
        role: 'user',
        sessionID: 'ses-fixture',
        time: { created: 2 },
        agent: 'code',
        model: { providerID: 'fixture', modelID: 'fixture' },
      },
      parts: [],
    };
    const b = assistant('b', { parentID: 'user-2', time: { created: 3 } }, [text('p2', 'b')]);
    const initial = project({ messages: [a, prompt, b], isStreaming: true });
    expect(project({ messages: [a, prompt, b], isStreaming: true })[0]).toBe(initial[0]);
    const updated = { ...b, parts: [text('p2', 'b', 'streamed')] };
    const streamed = project({ messages: [a, prompt, updated], isStreaming: true });
    expect(streamed[0]).toBe(initial[0]);
    expect(streamed[2].message.status).toEqual({ type: 'running' });
    const delivery = { status: 'queued' } as const;
    const changed = project({
      messages: [a, prompt, updated],
      isStreaming: true,
      pendingMessages: new Map([['a', delivery]]),
    });
    expect(changed[0]).not.toBe(streamed[0]);
    expect(changed[0].presentation.deliveryState).toBe(delivery);
    expect(changed[0].message.content[0]).toBe(streamed[0].message.content[0]);
    expect(changed[2]).toBe(streamed[2]);
  });

  it('keeps preparations and commits as decorations and grouping barriers', () => {
    const a = assistant('a');
    const b = assistant('b');
    const commit: SessionCommit = {
      commitHash: 'abc',
      commitMessage: 'Fixture',
      messageId: 'a',
      userMessageId: 'user-1',
      committedAt: '2026-10-28T00:00:00Z',
      pushStatus: 'pushed',
    };
    const preparation: PreparationAttempt = {
      id: 'prepare-1',
      triggerMessageId: 'b',
      status: 'completed',
      startedAt: 1,
      completedAt: 2,
      revision: 1,
      steps: [],
    };
    const rows = createCloudMessageProjector()({
      messages: [a, b],
      isStreaming: false,
      commitsAfterMessage: new Map([['a', [commit]]]),
      preparationByMessageId: new Map([['b', [preparation]]]),
    });
    expect(rows).toHaveLength(2);
    expect(rows[0].presentation.commits).toEqual([commit]);
    expect(rows[1].presentation.preparations).toEqual([preparation]);
    expect(rows.map(row => row.message.content)).toEqual([[], []]);
  });

  it.each(['pending', 'running', 'completed', 'error'] as const)(
    'preserves %s tool input, original identity and structured results',
    status => {
      const part = tool(status);
      const [row] = createCloudMessageProjector()({
        messages: [assistant('a', {}, [part])],
        isStreaming: true,
      });
      expect(row.presentation.parts[0].source).toBe(part);
      expect(row.presentation.parts[0].toolCallId).toBe('original-call');
      expect(row.message.content[0]).toMatchObject({
        type: 'tool-call',
        toolCallId: 'original-call',
        toolName: 'unknown_mcp',
      });
      if (status === 'completed')
        expect(row.message.content[0]).toMatchObject({
          result: { output: 'result', metadata: { structured: { rows: [1, 2] } } },
        });
      if (status === 'error')
        expect(row.message.content[0]).toMatchObject({
          isError: true,
          result: { error: 'failed' },
        });
    }
  );

  it('keeps hidden records available and preserves custom content and stripped files', () => {
    const parts: Part[] = [
      { id: 'step', type: 'step-start', sessionID: 'ses-fixture', messageID: 'a' },
      { ...tool('completed'), id: 'hidden', tool: 'plan_enter' },
      {
        id: 'file',
        type: 'file',
        sessionID: 'ses-fixture',
        messageID: 'a',
        mime: 'image/png',
        url: '',
        filename: 'fixture.png',
      },
      {
        id: 'subtask',
        type: 'subtask',
        sessionID: 'ses-fixture',
        messageID: 'a',
        prompt: 'Inspect',
        description: 'Task',
        agent: 'code',
      },
    ];
    const [row] = createCloudMessageProjector()({
      messages: [assistant('a', {}, parts)],
      isStreaming: false,
    });
    expect(row.presentation.parts.map(part => part.source)).toEqual(parts);
    expect(row.message.content).toEqual([
      { type: 'data', id: 'file', name: 'cloud-part', data: parts[2] },
      { type: 'data', id: 'subtask', name: 'cloud-part', data: parts[3] },
    ]);
  });

  it('maps failures, cancellation and read-only replay without inventing running state', () => {
    const project = createCloudMessageProjector();
    const aborted = assistant('a', {
      error: { name: 'MessageAbortedError', data: { message: 'Cancelled' } },
    });
    expect(project({ messages: [aborted], isStreaming: true })[0].message.status).toEqual({
      type: 'incomplete',
      reason: 'cancelled',
    });
    const legacyInterrupt = assistant('legacy-abort', {
      error: { name: 'UnknownError', data: { message: 'user_interrupt' } },
    });
    expect(project({ messages: [legacyInterrupt], isStreaming: true })[0].message.status).toEqual({
      type: 'incomplete',
      reason: 'cancelled',
    });
    const failed = assistant('failure', {
      error: { name: 'UnknownError', data: { message: 'Provider failed' } },
    });
    expect(project({ messages: [failed], isStreaming: true })[0].message.status).toEqual({
      type: 'incomplete',
      reason: 'error',
    });
    const incomplete = assistant('b', { time: { created: 3 } });
    expect(project({ messages: [incomplete], isStreaming: false })[0].message.status).toEqual({
      type: 'complete',
      reason: 'stop',
    });
    expect(
      cloudRuntimeGates({
        isLoading: true,
        isRunning: false,
        isReadOnly: true,
        isSendDisabled: false,
        canInterrupt: true,
      })
    ).toEqual({
      isLoading: true,
      isRunning: false,
      isDisabled: true,
      isSendDisabled: true,
      canCancel: false,
    });
    expect(
      cloudRuntimeGates({
        isLoading: false,
        isRunning: true,
        isReadOnly: false,
        isSendDisabled: true,
        canInterrupt: true,
      })
    ).toMatchObject({ isDisabled: false, isSendDisabled: true, canCancel: true });
  });
});

describe('Cloud projection transitions and replay', () => {
  const user = (id: string, parts: Part[] = []): StoredMessage => ({
    info: {
      id,
      role: 'user',
      sessionID: 'ses-fixture',
      time: { created: 0 },
      agent: 'code',
      model: { providerID: 'fixture', modelID: 'fixture' },
    },
    parts,
  });

  it('projects text and reasoning lifecycle through one projector and preserves unchanged part identity', () => {
    const project = createCloudMessageProjector();
    const stable = text('stable', 'a', 'Stable');
    const reasoning: Part = {
      id: 'reason',
      type: 'reasoning',
      messageID: 'a',
      sessionID: 'ses-fixture',
      text: 'Inspecting',
      time: { start: 1 },
    };
    const first = assistant('a', { time: { created: 1 } }, [
      stable,
      reasoning,
      text('stream', 'a', 'First'),
    ]);
    const initial = project({ messages: [first], isStreaming: true })[0];
    const updated = {
      ...first,
      parts: [
        stable,
        { ...reasoning, text: 'Inspecting the upload flow' },
        { ...text('stream', 'a', 'First second'), time: { start: 1 } },
      ],
    };
    const streaming = project({ messages: [updated], isStreaming: true })[0];
    expect(streaming.message.content).toEqual([
      { type: 'text', id: 'stable', text: 'Stable', status: { type: 'complete' } },
      {
        type: 'reasoning',
        id: 'reason',
        text: 'Inspecting the upload flow',
        status: { type: 'running' },
      },
      { type: 'text', id: 'stream', text: 'First second', status: { type: 'running' } },
    ]);
    expect(streaming.message.content[0]).toBe(initial.message.content[0]);
    const completed = project({
      messages: [
        {
          ...updated,
          info: { ...first.info, time: { created: 1, completed: 4 } },
          parts: updated.parts.map(part =>
            part.type === 'reasoning' || part.type === 'text'
              ? { ...part, time: { start: 1, end: 4 } }
              : part
          ),
        },
      ],
      isStreaming: false,
    })[0];
    expect(completed.message.status).toEqual({ type: 'complete', reason: 'stop' });
    expect(completed.message.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'stream',
          text: 'First second',
          status: { type: 'complete' },
        }),
        expect.objectContaining({
          id: 'reason',
          text: 'Inspecting the upload flow',
          status: { type: 'complete' },
        }),
      ])
    );
  });

  it('projects pending, running, completed and failed tool updates without losing source identity', () => {
    const project = createCloudMessageProjector();
    for (const status of ['pending', 'running', 'completed', 'error'] as const) {
      const part = tool(status);
      const row = project({
        messages: [assistant('a', { time: { created: 1 } }, [part])],
        isStreaming: true,
      })[0];
      expect(row.presentation.parts[0].source).toBe(part);
      expect(row.presentation.parts[0].toolCallId).toBe('original-call');
      const content = row.message.content[0];
      expect(content).toMatchObject({
        type: 'tool-call',
        toolCallId: 'original-call',
        toolName: 'unknown_mcp',
      });
      if (status === 'pending') expect(content).toMatchObject({ argsText: '{"nested":' });
      else expect(content).toMatchObject({ argsText: '{"nested":{"paths":["a.ts","b.ts"]}}' });
      if (status === 'completed')
        expect(content).toMatchObject({
          result: { output: 'result', metadata: { structured: { rows: [1, 2] } } },
        });
      else if (status === 'error')
        expect(content).toMatchObject({ isError: true, result: { error: 'failed' } });
      else expect(content).not.toHaveProperty('result');
    }
  });

  it('invalidates replaced decorations and sending state without replacing unchanged content', () => {
    const project = createCloudMessageProjector();
    const source = user('user', [text('user-text', 'user', 'Review')]);
    const preparation: PreparationAttempt = {
      id: 'prepare',
      triggerMessageId: 'user',
      status: 'running',
      startedAt: 1,
      revision: 1,
      steps: [],
    };
    const commit: SessionCommit = {
      commitHash: 'abc',
      commitMessage: 'Initial',
      messageId: 'user',
      userMessageId: 'user',
      committedAt: '2026-10-28T00:00:00Z',
      pushStatus: 'unknown',
    };
    const initial = project({
      messages: [source],
      isStreaming: false,
      preparationByMessageId: new Map([['user', [preparation]]]),
      commitsAfterMessage: new Map([['user', [commit]]]),
    })[0];
    const updatedPreparation = {
      ...preparation,
      status: 'completed' as const,
      completedAt: 2,
      revision: 2,
    };
    const updatedCommit = { ...commit, pushStatus: 'pushed' as const };
    const decorations = {
      preparationByMessageId: new Map([['user', [updatedPreparation]]]),
      commitsAfterMessage: new Map([['user', [updatedCommit]]]),
    };
    const updated = project({
      messages: [source],
      isStreaming: false,
      ...decorations,
      sendingMessageIds: new Set(['user']),
    })[0];
    expect(updated).not.toBe(initial);
    expect(updated.presentation.preparations[0]).toBe(updatedPreparation);
    expect(updated.presentation.commits[0]).toBe(updatedCommit);
    expect(updated.presentation.isSending).toBe(true);
    expect(updated.message.content[0]).toBe(initial.message.content[0]);
    const settled = project({ messages: [source], isStreaming: false, ...decorations })[0];
    expect(settled.presentation.isSending).toBe(false);
    expect(settled).not.toBe(updated);
  });

  it('reconciles user delivery and immutable replay with stable ordered IDs and compaction/review metadata', () => {
    const project = createCloudMessageProjector();
    const review = user('review', [
      text('review-text', 'review', '<worktree-review>Review saved changes</worktree-review>'),
    ]);
    const compaction = user('compact', [
      {
        id: 'compact-part',
        type: 'compaction',
        sessionID: 'ses-fixture',
        messageID: 'compact',
        auto: true,
      },
    ]);
    const reply = assistant('reply', { parentID: 'review' }, [
      text('reply-text', 'reply', 'Reviewed'),
    ]);
    const sources = [review, reply, compaction];
    const sending = project({
      messages: sources,
      isStreaming: false,
      sendingMessageIds: new Set(['review']),
    });
    const queued = project({
      messages: sources,
      isStreaming: false,
      pendingMessages: new Map([['review', { status: 'queued' }]]),
    });
    expect(queued[0].presentation.isSending).toBe(false);
    expect(queued[0].presentation.deliveryState).toEqual({ status: 'queued' });
    expect(queued[1]).toBe(sending[1]);
    const failed = project({
      messages: sources,
      isStreaming: false,
      pendingMessages: new Map([
        ['review', { status: 'failed', error: 'Retry', reason: 'exhausted' }],
      ]),
    });
    expect(failed[0].presentation.deliveryState).toMatchObject({
      status: 'failed',
      reason: 'exhausted',
    });
    const replay = project({ messages: JSON.parse(JSON.stringify(sources)), isStreaming: false });
    expect(replay.map(row => row.message.id)).toEqual(['review', 'reply', 'compact']);
    expect(replay.flatMap(row => row.presentation.messageIds)).toEqual([
      'review',
      'reply',
      'compact',
    ]);
    expect(replay[0].presentation.deliveryState).toBeUndefined();
    expect(replay[0].presentation.parts[0].source).toEqual(review.parts[0]);
    expect(replay[2].presentation.parts[0].source).toEqual(compaction.parts[0]);
    expect(replay[2].message.content).toEqual([
      { type: 'data', id: 'compact-part', name: 'cloud-part', data: compaction.parts[0] },
    ]);
  });
});

it('invalidates preparation and commit replacements independently', () => {
  const project = createCloudMessageProjector();
  const source = assistant('a', {}, [text('text', 'a', 'Unchanged')]);
  const preparation: PreparationAttempt = {
    id: 'prepare',
    triggerMessageId: 'a',
    status: 'running',
    startedAt: 1,
    revision: 1,
    steps: [],
  };
  const commit: SessionCommit = {
    commitHash: 'abc',
    commitMessage: 'Initial',
    messageId: 'a',
    userMessageId: 'user-1',
    committedAt: '2026-10-28T00:00:00Z',
    pushStatus: 'unknown',
  };
  const preparationByMessageId = new Map([['a', [preparation]]]);
  const commitsAfterMessage = new Map([['a', [commit]]]);
  const unaffected = assistant('unaffected', { parentID: 'other-turn' }, [
    text('other', 'unaffected', 'Other'),
  ]);
  const fixed = {
    messages: [source, unaffected],
    isStreaming: false,
    preparationByMessageId,
    commitsAfterMessage,
  };
  const firstRows = project(fixed);
  const initial = firstRows[0];
  const preparations = new Map([['a', [{ ...preparation, revision: 2, steps: [] }]]]);
  const prepInput = { ...fixed, preparationByMessageId: preparations };
  const prepRows = project(prepInput);
  const prepOnly = prepRows[0];
  expect(prepRows[1]).toBe(firstRows[1]);
  expect(project(prepInput)[0]).toBe(prepOnly);
  expect(prepOnly).not.toBe(initial);
  expect(prepOnly.presentation.preparations[0].revision).toBe(2);
  expect(prepOnly.presentation.commits).toBe(initial.presentation.commits);
  expect(prepOnly.message.content[0]).toBe(initial.message.content[0]);
  const commits = new Map([['a', [{ ...commit, pushStatus: 'pushed' as const }]]]);
  const commitInput = {
    ...fixed,
    preparationByMessageId: preparations,
    commitsAfterMessage: commits,
  };
  const commitRows = project(commitInput);
  const commitOnly = commitRows[0];
  expect(commitRows[1]).toBe(firstRows[1]);
  expect(project(commitInput)[0]).toBe(commitOnly);
  expect(commitOnly).not.toBe(prepOnly);
  expect(commitOnly.presentation.commits[0].pushStatus).toBe('pushed');
  expect(commitOnly.presentation.preparations).toBe(prepOnly.presentation.preparations);
  expect(commitOnly.message.content[0]).toBe(prepOnly.message.content[0]);
});

it('projects visible part indices aligned with content and completed agent-work metadata', () => {
  const hiddenStep: Part = {
    id: 'step',
    type: 'step-start',
    sessionID: 'ses-fixture',
    messageID: 'a',
  };
  const hiddenEmpty = text('empty', 'a', '   ');
  const hiddenPlan: ToolPart = { ...tool('completed'), id: 'plan', tool: 'plan_enter' };
  const workTool: ToolPart = {
    id: 'work-tool',
    type: 'tool',
    sessionID: 'ses-fixture',
    messageID: 'a',
    callID: 'call-work',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'ls -la' },
      output: 'ok',
      metadata: {},
      title: 'bash',
      time: { start: 1000, end: 4000 },
    },
  };
  const answer = text('answer', 'a', 'Done');
  const [row] = createCloudMessageProjector()({
    messages: [assistant('a', {}, [hiddenStep, hiddenEmpty, hiddenPlan, workTool, answer])],
    isStreaming: false,
  });
  expect(row.message.content).toMatchObject([{ type: 'tool-call' }, { type: 'text' }]);
  expect(row.presentation.segments).toHaveLength(2);
  const [work, chat] = row.presentation.segments;
  if (work.type !== 'agent-work' || chat.type !== 'chat') {
    throw new Error('Expected agent-work followed by chat segment');
  }
  expect(work).toMatchObject({
    type: 'agent-work',
    partIndices: [0],
    scrollAnchorIds: ['work-tool'],
    working: false,
    summary: 'Worked for 3s · 1 tool call',
  });
  expect(work.activity).toBeUndefined();
  expect(chat).toMatchObject({ type: 'chat', partIndices: [1] });
  expect(chat.parts.map(part => part.id)).toEqual(['answer']);
});

it('projects streaming tool activity and working summaries for agent-work segments', () => {
  const hiddenStep: Part = {
    id: 'step',
    type: 'step-start',
    sessionID: 'ses-fixture',
    messageID: 'a',
  };
  const runningTool: ToolPart = {
    id: 'running-tool',
    type: 'tool',
    sessionID: 'ses-fixture',
    messageID: 'a',
    callID: 'call-running',
    tool: 'bash',
    state: { status: 'running', input: { command: 'ls -la' }, time: { start: 1 } },
  };
  const [row] = createCloudMessageProjector()({
    messages: [assistant('a', { time: { created: 1 } }, [hiddenStep, runningTool])],
    isStreaming: true,
  });
  expect(row.presentation.segments).toMatchObject([
    {
      type: 'agent-work',
      partIndices: [0],
      scrollAnchorIds: ['running-tool'],
      working: true,
      summary: 'Working · 1 tool call',
      activity: 'bash: ls -la',
    },
  ]);
});

it('derives grouped assistant error and status from the last source message', () => {
  const failedFirst = assistant(
    'failed-first',
    { error: { name: 'UnknownError', data: { message: 'Provider failed' } } },
    [text('p1', 'failed-first')]
  );
  const cleanLast = assistant('clean-last', {}, [text('p2', 'clean-last')]);
  const [cleanRow] = createCloudMessageProjector()({
    messages: [failedFirst, cleanLast],
    messageGroups: [[failedFirst, cleanLast]],
    isStreaming: false,
  });
  expect(cleanRow.presentation.error).toBeUndefined();
  expect(cleanRow.message.status).toEqual({ type: 'complete', reason: 'stop' });

  const cleanFirst = assistant('clean-first', {}, [text('p3', 'clean-first')]);
  const abortedLast = assistant(
    'aborted-last',
    { error: { name: 'MessageAbortedError', data: { message: 'Cancelled' } } },
    [text('p4', 'aborted-last')]
  );
  const [abortedRow] = createCloudMessageProjector()({
    messages: [cleanFirst, abortedLast],
    messageGroups: [[cleanFirst, abortedLast]],
    isStreaming: false,
  });
  expect(abortedRow.presentation.error).toEqual(abortedLast.info.error);
  expect(abortedRow.message.status).toEqual({ type: 'incomplete', reason: 'cancelled' });
});

it('projects historical shared segments without live activity and recomputes on mode changes', () => {
  const project = createCloudMessageProjector();
  const progress: TextPart = {
    id: 'progress',
    type: 'text',
    sessionID: 'ses-fixture',
    messageID: 'a',
    text: 'Initializing snapshot...',
    synthetic: true,
  };
  const runningTool: ToolPart = {
    id: 'running-tool',
    type: 'tool',
    sessionID: 'ses-fixture',
    messageID: 'a',
    callID: 'call-running',
    tool: 'bash',
    state: { status: 'running', input: { command: 'ls -la' }, time: { start: 1 } },
  };
  const source = assistant('a', { time: { created: 1 } }, [progress, runningTool]);
  const live = project({ messages: [source], isStreaming: true })[0];
  expect(live.presentation.segments.map(segment => segment.type)).toEqual(['chat', 'agent-work']);
  const liveWork = live.presentation.segments[1];
  if (liveWork?.type !== 'agent-work') throw new Error('Expected live agent-work segment');
  expect(liveWork).toMatchObject({ working: true, activity: 'bash: ls -la' });

  const historical = project({
    messages: [source],
    isStreaming: true,
    presentationMode: 'historical',
  })[0];
  expect(historical).not.toBe(live);
  expect(historical.presentation.segments.map(segment => segment.type)).toEqual(['agent-work']);
  const historicalWork = historical.presentation.segments[0];
  if (historicalWork?.type !== 'agent-work') {
    throw new Error('Expected historical agent-work segment');
  }
  expect(historicalWork).toMatchObject({ working: false, summary: '1 tool call' });
  expect(historicalWork.activity).toBeUndefined();

  const liveAgain = project({ messages: [source], isStreaming: true, presentationMode: 'live' })[0];
  expect(liveAgain).not.toBe(historical);
  expect(liveAgain.presentation.segments.map(segment => segment.type)).toEqual([
    'chat',
    'agent-work',
  ]);
});

it('does not read tool durations when streaming projection computes a working summary', () => {
  let timeReads = 0;
  const state = {
    status: 'completed' as const,
    input: { command: 'pnpm test' },
    output: 'ok',
    title: 'shell',
    metadata: {},
    time: { start: 1, end: 4001 },
  };
  Object.defineProperty(state, 'time', {
    enumerable: true,
    get() {
      timeReads++;
      return { start: 1, end: 4001 };
    },
  });
  const completedTool: ToolPart = {
    id: 'completed-tool',
    type: 'tool',
    sessionID: 'ses-fixture',
    messageID: 'a',
    callID: 'call-completed',
    tool: 'bash',
    state,
  };
  const streamingReasoning: Part = {
    id: 'reasoning-stream',
    type: 'reasoning',
    sessionID: 'ses-fixture',
    messageID: 'a',
    text: 'Inspecting',
    time: { start: 5 },
  };

  const [row] = createCloudMessageProjector()({
    messages: [assistant('a', { time: { created: 1 } }, [completedTool, streamingReasoning])],
    isStreaming: true,
  });

  expect(timeReads).toBe(0);
  expect(row.presentation.segments).toMatchObject([
    {
      type: 'agent-work',
      working: true,
      summary: 'Working · 1 tool call · reasoning',
    },
  ]);
});

it('projects streaming reasoning as thinking activity with working summary', () => {
  const hiddenStep: Part = {
    id: 'step',
    type: 'step-start',
    sessionID: 'ses-fixture',
    messageID: 'a',
  };
  const reasoning: Part = {
    id: 'reasoning-stream',
    type: 'reasoning',
    sessionID: 'ses-fixture',
    messageID: 'a',
    text: 'Inspecting',
    time: { start: 1 },
  };
  const [row] = createCloudMessageProjector()({
    messages: [assistant('a', { time: { created: 1 } }, [hiddenStep, reasoning])],
    isStreaming: true,
  });
  expect(row.presentation.segments).toMatchObject([
    {
      type: 'agent-work',
      partIndices: [0],
      scrollAnchorIds: ['reasoning-stream'],
      working: true,
      summary: 'Working · reasoning',
      activity: 'Thinking',
    },
  ]);
});

it('retains segments across unchanged streaming updates and recomputes when streaming changes', () => {
  const project = createCloudMessageProjector();
  const source = assistant('a', { time: { created: 1 } }, [tool('running')]);
  const initial = project({ messages: [source], isStreaming: true })[0];
  const repeated = project({ messages: [source], isStreaming: true })[0];
  expect(repeated).toBe(initial);
  expect(repeated.presentation.segments).toBe(initial.presentation.segments);
  expect(initial.presentation.segments[0]).toMatchObject({ working: true });

  const stopped = project({ messages: [source], isStreaming: false })[0];
  expect(stopped).not.toBe(initial);
  expect(stopped.presentation.segments).not.toBe(initial.presentation.segments);
  expect(stopped.presentation.segments[0]).toMatchObject({
    working: false,
    summary: '1 tool call',
  });
});

it('projects reasoning with repeated unclosed HTML comment openers in linear time', () => {
  const reasoning: Part = {
    id: 'reasoning',
    type: 'reasoning',
    sessionID: 'ses-fixture',
    messageID: 'a',
    text: '<!--'.repeat(50_000) + ' visible',
    time: { start: 1, end: 2 },
  };
  const source = assistant('a', {}, [reasoning]);
  const startedAt = performance.now();
  const [row] = createCloudMessageProjector()({ messages: [source], isStreaming: false });
  expect(row.presentation.segments).toHaveLength(1);
  expect(performance.now() - startedAt).toBeLessThan(250);
});

it('does not reread unchanged transcript prefix messages during streaming projection updates', () => {
  const project = createCloudMessageProjector();
  const prefixCount = 24;
  const reads = new Array<number>(prefixCount).fill(0);
  const prefix: StoredMessage[] = [];
  for (let index = 0; index < prefixCount; index++) {
    const id = `prefix-${index}`;
    const source = assistant(
      id,
      { sessionID: `ses-${index}`, parentID: `prompt-${index}`, time: { created: index + 1 } },
      [text(`part-${index}`, id, `value-${index}`)]
    );
    prefix.push({
      get info() {
        reads[index] = (reads[index] ?? 0) + 1;
        return source.info;
      },
      get parts() {
        reads[index] = (reads[index] ?? 0) + 1;
        return source.parts;
      },
    } as unknown as StoredMessage);
  }
  const tail = assistant(
    'tail',
    { sessionID: 'ses-tail', parentID: 'prompt-tail', time: { created: 100 } },
    [text('tail-part', 'tail', 'first')]
  );
  const first = project({ messages: [...prefix, tail], isStreaming: true });
  expect(first).toHaveLength(prefixCount + 1);
  reads.fill(0);

  const updatedTail = { ...tail, parts: [text('tail-part', 'tail', 'second')] };
  const next = project({ messages: [...prefix, updatedTail], isStreaming: true });
  for (let index = 0; index < prefixCount - 1; index++) {
    expect(next[index]).toBe(first[index]);
    expect(reads[index]).toBe(0);
  }
  expect(next[prefixCount]!.message.content).toEqual([
    { type: 'text', id: 'tail-part', text: 'second', status: { type: 'complete' } },
  ]);
});

it('matches fresh projection across incremental updates and full-rebuild fallbacks', () => {
  const reference = createCloudMessageProjector();
  const check = (
    project: ReturnType<typeof createCloudMessageProjector>,
    input: CloudProjectionInput
  ) => {
    const actual = project(input);
    const fullInput: CloudProjectionInput = {
      ...input,
      messageGroups:
        input.messageGroups ??
        groupConversationMessages(
          [...input.messages],
          input.preparationByMessageId ?? new Map(),
          input.commitsAfterMessage ?? new Map()
        ),
    };
    expect(actual).toEqual(reference(fullInput));
    return actual;
  };
  const prompt = (id: string, created: number): StoredMessage => ({
    info: {
      id,
      role: 'user',
      sessionID: 'ses-fixture',
      time: { created },
      agent: 'code',
      model: { providerID: 'fixture', modelID: 'fixture' },
    },
    parts: [],
  });

  const project = createCloudMessageProjector();
  const promptOne = prompt('u1', 1);
  const a = assistant('a', { parentID: 'u1', time: { created: 2 } }, [text('p1', 'a', 'A')]);
  const b = assistant('b', { parentID: 'u1', time: { created: 3 } }, [text('p2', 'b', 'B')]);
  check(project, { messages: [promptOne, a, b], isStreaming: true });
  const bUpdated = { ...b, parts: [text('p2', 'b', 'B2')] };
  check(project, { messages: [promptOne, a, bUpdated], isStreaming: true });
  const promptTwo = prompt('u2', 4);
  const c = assistant('c', { parentID: 'u2', time: { created: 5 } }, [text('p3', 'c', 'C')]);
  check(project, { messages: [promptOne, a, bUpdated, promptTwo, c], isStreaming: true });
  check(project, {
    messages: [promptOne, a, bUpdated, promptTwo, c],
    isStreaming: false,
    pendingMessages: new Map([['u2', { status: 'queued' } as const]]),
  });
  check(project, {
    messages: [promptOne, a, bUpdated, promptTwo, c],
    isStreaming: false,
    sendingMessageIds: new Set(['c']),
  });
  check(project, { messages: [promptOne, a, bUpdated, promptTwo], isStreaming: false });
  check(project, {
    messages: [promptOne, a, bUpdated, promptTwo, c],
    isStreaming: false,
    messageGroups: [[promptOne], [a, bUpdated], [promptTwo, c]],
  });
  check(project, { messages: [promptOne, a, bUpdated, promptTwo, c], isStreaming: false });

  const detachedProject = createCloudMessageProjector();
  const first = assistant('detached-a', { parentID: 'same' }, [text('dp1', 'detached-a')]);
  const second = assistant('detached-b', { parentID: 'same' }, [text('dp2', 'detached-b')]);
  check(detachedProject, { messages: [first, second], isStreaming: false });
  check(detachedProject, { messages: [second], isStreaming: false });
  const colliding = assistant('detached-a', { parentID: 'same' }, [text('dp3', 'detached-a')]);
  check(detachedProject, { messages: [second, colliding], isStreaming: false });

  const tailSplitProject = createCloudMessageProjector();
  const removed = assistant('removed', { parentID: 'p' }, [text('tp1', 'removed')]);
  const kept = assistant('kept', { parentID: 'p' }, [text('tp2', 'kept')]);
  check(tailSplitProject, { messages: [removed, kept], isStreaming: false });
  check(tailSplitProject, { messages: [kept], isStreaming: false });
  const added = assistant('added', { parentID: 'kept' }, [text('tp3', 'added')]);
  const readded = assistant('removed', { parentID: 'kept' }, [text('tp4', 'removed')]);
  check(tailSplitProject, { messages: [kept, added, readded], isStreaming: false });
  const splitTail = assistant('removed', { parentID: 'added' }, [text('tp4', 'removed')]);
  const splitRows = check(tailSplitProject, {
    messages: [kept, added, splitTail],
    isStreaming: false,
  });
  expect(new Set(splitRows.map(row => row.message.id)).size).toBe(splitRows.length);

  const parentProject = createCloudMessageProjector();
  const x = assistant('x', { parentID: 'prompt-x', time: { created: 1 } }, [text('px', 'x')]);
  const y = assistant('y', { parentID: 'late', time: { created: 2 } }, [text('py', 'y')]);
  check(parentProject, { messages: [x, y], isStreaming: false });
  const late = assistant('late', { parentID: 'prompt-late', time: { created: 3 } }, [
    text('pl', 'late'),
  ]);
  check(parentProject, { messages: [x, y, late], isStreaming: false });
});

it('reuses unchanged part wrappers and segments while updating a streamed final text part', () => {
  const project = createCloudMessageProjector();
  let prefixReads = 0;
  const countedPart = <T extends Part>(part: T): T =>
    new Proxy(part, {
      get(target, property, receiver) {
        if (typeof property === 'string') prefixReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });

  const prefixParts: Part[] = [];
  for (let index = 0; index < 32; index++) {
    prefixParts.push(countedPart(text(`prefix-${index}`, 'a', `value-${index}`)));
  }
  const toolPart = countedPart({
    ...tool('completed'),
    id: 'prefix-tool',
    messageID: 'a',
    callID: 'prefix-call',
  });
  prefixParts.push(toolPart);
  const initialPart: TextPart = { ...text('stream', 'a', 'chunk-0'), time: { start: 1 } };
  const source = assistant('a', { time: { created: 1 } }, [...prefixParts, initialPart]);
  const initial = project({ messages: [source], isStreaming: true })[0];
  const initialParts = initial.presentation.parts;
  const initialVisible = initial.presentation.visibleParts;
  const initialSegments = initial.presentation.segments;
  const initialContent = initial.message.content;
  const toolWrapper = initialParts.find(part => part.id === 'prefix-tool');
  expect(initialSegments).toHaveLength(3);
  expect(toolWrapper).toBeDefined();

  prefixReads = 0;
  let latest = initial;
  for (let token = 1; token <= 20; token++) {
    const nextPart: TextPart = { ...text('stream', 'a', `chunk-${token}`), time: { start: 1 } };
    const updated = { ...source, parts: [...prefixParts, nextPart] };
    latest = project({ messages: [updated], isStreaming: true })[0];
    expect(prefixReads).toBe(0);
    expect(latest).not.toBe(initial);
    expect(latest.presentation.id).toBe(initial.presentation.id);
    for (let index = 0; index < initialParts.length - 1; index++) {
      expect(latest.presentation.parts[index]).toBe(initialParts[index]);
      expect(latest.presentation.visibleParts[index]).toBe(initialVisible[index]);
      expect(latest.message.content[index]).toBe(initialContent[index]);
    }
    expect(latest.presentation.parts.at(-1)?.source).toBe(nextPart);
    expect(latest.presentation.segments[0]).toBe(initialSegments[0]);
    expect(latest.presentation.segments[1]).toBe(initialSegments[1]);
    expect(latest.presentation.segments[2]).not.toBe(initialSegments[2]);
    expect(latest.presentation.segments[2]?.parts.at(-1)).toBe(nextPart);
    const tailWrapper = latest.presentation.parts.at(-1);
    expect(
      findCloudPartPresentation(latest.presentation, {
        type: 'text',
        id: 'stream',
      } as unknown as MessagePartState)
    ).toBe(tailWrapper);
    expect(
      findCloudPartPresentation(latest.presentation, {
        type: 'text',
        id: 'prefix-0',
      } as unknown as MessagePartState)
    ).toBe(initialParts[0]);
    expect(
      findCloudPartPresentation(latest.presentation, {
        type: 'tool-call',
        toolCallId: 'prefix-call',
      } as unknown as MessagePartState)
    ).toBe(toolWrapper);
    expect(prefixReads).toBe(0);
  }

  expect(initial.presentation.parts.at(-1)?.source).toBe(initialPart);
  expect(initial.presentation.visibleParts.at(-1)).toBe(initialPart);
  expect(initial.presentation.segments[2]?.parts.at(-1)).toBe(initialPart);
  expect(initial.message.content.at(-1)).toEqual({
    type: 'text',
    id: 'stream',
    text: 'chunk-0',
    status: { type: 'running' },
  });
  expect(
    findCloudPartPresentation(initial.presentation, {
      type: 'text',
      id: 'stream',
    } as unknown as MessagePartState)
  ).toBe(initialParts.at(-1));
  expect(latest.presentation.segments[0]).toBe(initialSegments[0]);
});

it('does not reprocess unchanged assistant group members during streamed tail updates', () => {
  const project = createCloudMessageProjector();
  let earlierReads = 0;
  const countedPart = <T extends Part>(part: T): T =>
    new Proxy(part, {
      get(target, property, receiver) {
        if (typeof property === 'string') earlierReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
  const earlierParts: Part[] = [
    countedPart(text('early-1', 'early', 'Earlier')),
    countedPart({
      ...tool('completed'),
      id: 'early-tool',
      messageID: 'early',
      callID: 'early-call',
    }),
  ];
  const earlier = assistant(
    'early',
    { sessionID: 's', parentID: 'u', time: { created: 1 } },
    earlierParts
  );
  const lastPrefix = text('late-prefix', 'late', 'Prefix');
  const initialPart: TextPart = { ...text('late-stream', 'late', 'chunk-0'), time: { start: 1 } };
  const lastBase = assistant('late', { sessionID: 's', parentID: 'u', time: { created: 2 } }, [
    lastPrefix,
    initialPart,
  ]);
  const initial = project({ messages: [earlier, lastBase], isStreaming: true })[0];
  expect(initial.presentation.messageIds).toEqual(['early', 'late']);
  const initialParts = initial.presentation.parts;
  const initialSegments = initial.presentation.segments;

  earlierReads = 0;
  let latest = initial;
  for (let token = 1; token <= 10; token++) {
    const nextPart: TextPart = {
      ...text('late-stream', 'late', `chunk-${token}`),
      time: { start: 1 },
    };
    const updatedLast = { ...lastBase, parts: [lastPrefix, nextPart] };
    latest = project({ messages: [earlier, updatedLast], isStreaming: true })[0];
    expect(earlierReads).toBe(0);
    expect(latest.presentation.id).toBe('early');
    expect(latest.presentation.messageIds).toEqual(['early', 'late']);
    expect(latest.presentation.parts[0]).toBe(initialParts[0]);
    expect(latest.presentation.parts[1]).toBe(initialParts[1]);
    expect(latest.presentation.segments[0]).toBe(initialSegments[0]);
    expect(latest.presentation.segments[1]).toBe(initialSegments[1]);
    expect(latest.presentation.segments.at(-1)?.parts.at(-1)).toBe(nextPart);
    expect(
      findCloudPartPresentation(latest.presentation, {
        type: 'text',
        id: 'early-1',
      } as unknown as MessagePartState)
    ).toBe(initialParts[0]);
  }
  expect(earlierReads).toBe(0);
  expect(initial.presentation.parts.at(-1)?.source).toBe(initialPart);
  expect(latest.presentation.parts.at(-1)?.source).not.toBe(initialPart);
});

it('matches fresh projection across repeated streamed text updates and fallback transitions', () => {
  const history: CloudProjectionInput[] = [];
  const check = (
    project: ReturnType<typeof createCloudMessageProjector>,
    input: CloudProjectionInput
  ) => {
    const actual = project(input);
    const fresh = createCloudMessageProjector();
    for (const past of history) fresh(past);
    const fullInput: CloudProjectionInput = {
      ...input,
      messageGroups:
        input.messageGroups ??
        groupConversationMessages(
          [...input.messages],
          input.preparationByMessageId ?? new Map(),
          input.commitsAfterMessage ?? new Map()
        ),
    };
    expect(actual).toEqual(fresh(fullInput));
    history.push(input);
    return actual;
  };

  const project = createCloudMessageProjector();
  const prefix = text('stable-part', 'a', 'Stable');
  const initialPart: TextPart = { ...text('stream-part', 'a', 'chunk-0'), time: { start: 1 } };
  const base = assistant('a', { time: { created: 1 } }, [prefix, initialPart]);
  check(project, { messages: [base], isStreaming: true });

  let currentPart: Part = initialPart;
  for (let token = 1; token <= 10; token++) {
    currentPart = {
      ...text('stream-part', 'a', `chunk-${token}`),
      time: { start: 1 },
    };
    check(project, { messages: [{ ...base, parts: [prefix, currentPart] }], isStreaming: true });
  }

  const whitespace = text('stream-part', 'a', '   ');
  check(project, { messages: [{ ...base, parts: [prefix, whitespace] }], isStreaming: true });
  const restored = { ...text('stream-part', 'a', 'Restored'), time: { start: 1 } };
  check(project, { messages: [{ ...base, parts: [prefix, restored] }], isStreaming: true });

  const completedPart = { ...text('stream-part', 'a', 'Complete'), time: { start: 1, end: 2 } };
  check(project, { messages: [{ ...base, parts: [prefix, completedPart] }], isStreaming: true });
  check(project, { messages: [{ ...base, parts: [prefix, restored] }], isStreaming: true });
  check(project, {
    messages: [{ ...base, parts: [prefix, restored, text('appended', 'a', 'Extra')] }],
    isStreaming: true,
  });
  check(project, { messages: [{ ...base, parts: [restored] }], isStreaming: true });
  check(project, {
    messages: [
      base,
      assistant('b', { parentID: 'user-1', time: { created: 2 } }, [
        { ...text('b-stream', 'b', 'Next'), time: { start: 2 } },
      ]),
    ],
    isStreaming: true,
  });
  check(project, { messages: [base], isStreaming: true });

  const completedBase = assistant('a', { time: { created: 1, completed: 5 } }, [
    prefix,
    { ...text('stream-part', 'a', 'Streaming'), time: { start: 1 } },
  ]);
  check(project, { messages: [completedBase], isStreaming: true });
  const completedMessage = {
    ...completedBase,
    parts: [prefix, { ...text('stream-part', 'a', 'Streaming'), time: { start: 1, end: 2 } }],
  };
  check(project, { messages: [completedMessage], isStreaming: true });

  // Toggling streaming while a completed message retains a streaming prefix part
  // must recompute the row instead of reusing stale incremental streaming state.
  const completedPrefixPart: TextPart = {
    ...text('completed-prefix', 'completed-a', 'Prefix'),
    time: { start: 2 },
  };
  const completedWithStreamingPrefix = assistant(
    'completed-a',
    { time: { created: 2, completed: 5 } },
    [
      completedPrefixPart,
      { ...text('completed-tail', 'completed-a', 'Tail 1'), time: { start: 3, end: 4 } },
    ]
  );
  check(project, { messages: [completedWithStreamingPrefix], isStreaming: false });
  const completedTailUpdated = {
    ...completedWithStreamingPrefix,
    parts: [
      completedPrefixPart,
      { ...text('completed-tail', 'completed-a', 'Tail 2'), time: { start: 3, end: 4 } },
    ],
  };
  const toggled = check(project, {
    messages: [completedTailUpdated],
    isStreaming: true,
  })[0];
  expect(toggled.presentation.isStreaming).toBe(true);
  expect(toggled.message.status).toEqual({ type: 'running' });

  const regrouped = assistant('a', { parentID: 'different-parent', time: { created: 1 } }, [
    prefix,
    { ...text('stream-part', 'a', 'Regrouped'), time: { start: 1 } },
  ]);
  check(project, { messages: [regrouped], isStreaming: true });
});

it('preserves first-match lookup semantics for duplicate part ids on incremental snapshots', () => {
  const project = createCloudMessageProjector();
  const duplicatePrefix = text('duplicate', 'a', 'First wins');
  const initialTail: TextPart = { ...text('duplicate', 'a', 'chunk-0'), time: { start: 1 } };
  const source = assistant('a', { time: { created: 1 } }, [duplicatePrefix, initialTail]);
  const initial = project({ messages: [source], isStreaming: true })[0];
  const firstWrapper = initial.presentation.parts[0];
  const initialTailWrapper = initial.presentation.parts[1];

  const nextTail: TextPart = { ...text('duplicate', 'a', 'chunk-1'), time: { start: 1 } };
  const next = project({
    messages: [{ ...source, parts: [duplicatePrefix, nextTail] }],
    isStreaming: true,
  })[0];
  expect(next.presentation.parts[0]).toBe(firstWrapper);
  expect(next.presentation.parts[1]).not.toBe(initialTailWrapper);
  expect(next.presentation.parts[1]?.source).toBe(nextTail);
  expect(
    findCloudPartPresentation(next.presentation, {
      type: 'text',
      id: 'duplicate',
    } as unknown as MessagePartState)
  ).toBe(firstWrapper);
  expect(
    findCloudPartPresentation(initial.presentation, {
      type: 'text',
      id: 'duplicate',
    } as unknown as MessagePartState)
  ).toBe(firstWrapper);
  expect(initial.presentation.parts[1]).toBe(initialTailWrapper);
});

describe('Consecutive assistant grouping mode', () => {
  it('groups consecutive assistants across session and parent boundaries incrementally', () => {
    const project = createCloudMessageProjector();
    const a = assistant('a', { sessionID: 's1', parentID: 'p1' }, [text('p1', 'a', 'A')]);
    const b = assistant('b', { sessionID: 's2', parentID: 'p2' }, [text('p2', 'b', 'B')]);
    const prompt: StoredMessage = {
      info: {
        id: 'u1',
        role: 'user',
        sessionID: 's1',
        time: { created: 1 },
        agent: 'code',
        model: { providerID: 'fixture', modelID: 'fixture' },
      },
      parts: [],
    };
    const first = project({
      messages: [prompt, a, b],
      groupingMode: 'consecutive-assistant',
      isStreaming: true,
    });
    expect(first.map(row => row.presentation.messageIds)).toEqual([['u1'], ['a', 'b']]);

    const c = assistant('c', { sessionID: 's3', parentID: 'p3' }, [text('p3', 'c', 'C')]);
    const next = project({
      messages: [prompt, a, b, c],
      groupingMode: 'consecutive-assistant',
      isStreaming: true,
    });
    expect(next.map(row => row.presentation.messageIds)).toEqual([['u1'], ['a', 'b', 'c']]);
    expect(next[0]).toBe(first[0]);
    expect(next[0].presentation.messageIds).toEqual(['u1']);
  });
});
