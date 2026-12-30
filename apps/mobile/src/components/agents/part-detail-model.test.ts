/* eslint-disable max-lines -- one cohesive suite for the sheet title, the centering rule and the auto-follow rule */
import {
  type Part,
  type ReasoningPart,
  type StoredMessage,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ToolListModelModule from './tool-list-model';

import {
  createPartByIdIndex,
  findPartById,
  getPartDetailTitle,
  type PartDetailTitle,
  shouldAutoFollowPartDetail,
  shouldCenterPartDetail,
} from './part-detail-model';
import { buildTodoListModel } from './tool-list-model';

const { getToolDisplay } = vi.hoisted(() => ({
  getToolDisplay: vi.fn(),
}));
vi.mock('./tool-card-display', () => ({ getToolDisplay }));
vi.mock('./tool-list-model', async importOriginal => {
  const actual = await importOriginal<typeof ToolListModelModule>();
  return { ...actual, buildTodoListModel: vi.fn(actual.buildTodoListModel) };
});

function makeToolPart(
  overrides: { tool?: string; input?: Record<string, unknown>; state?: ToolPart['state'] } = {}
): ToolPart {
  return {
    id: 'tool-1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: 'call-1',
    tool: overrides.tool ?? 'bash',
    state: overrides.state ?? {
      status: 'completed',
      input: overrides.input ?? { command: 'echo hi' },
      output: '',
      title: 'bash',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

function makeReasoningPart(text: string, ended = true): ReasoningPart {
  return {
    id: 'r1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'reasoning',
    text,
    time: { start: 1, end: ended ? 2 : undefined },
  };
}

function makeTextPart(): Part {
  return {
    id: 'text-1',
    sessionID: 's1',
    messageID: 'm1',
    type: 'text',
    text: 'hello',
  };
}

function makeMessage(parts: Part[]): StoredMessage {
  return {
    info: {
      id: `msg-${parts[0]?.id ?? 'x'}`,
      sessionID: 's1',
      role: 'user',
      time: { created: 1 },
      agent: 'test',
      model: { providerID: 'kilo', modelID: 'claude-sonnet-4' },
    },
    parts,
  };
}

describe('findPartById', () => {
  beforeEach(() => {
    getToolDisplay.mockReset();
  });

  it('finds a part across multiple messages', () => {
    const messages = [
      makeMessage([makeToolPart(), makeReasoningPart('r')]),
      makeMessage([makeTextPart()]),
    ];
    expect(findPartById(messages, 'tool-1')?.id).toBe('tool-1');
    expect(findPartById(messages, 'text-1')?.type).toBe('text');
  });

  it('returns null for an unknown id', () => {
    const messages = [makeMessage([makeToolPart()])];
    expect(findPartById(messages, 'nope')).toBeNull();
  });

  it('returns null for empty messages', () => {
    expect(findPartById([], 'nope')).toBeNull();
  });
});

describe('createPartByIdIndex', () => {
  it('tracks streaming, prepends, deletions, reorders and vanished parts', () => {
    const index = createPartByIdIndex();
    const a = makeMessage([makeToolPart()]);
    const b = makeMessage([makeReasoningPart('first')]);
    const c = makeMessage([makeTextPart()]);

    expect(index.resolve([a, b], 'r1')?.type).toBe('reasoning');

    // Streaming replaces the tail part while earlier messages keep identity.
    const streamed = makeMessage([makeReasoningPart('second')]);
    expect(index.resolve([a, streamed], 'r1')).toEqual(streamed.parts[0]);

    // Prepending shifts message positions without losing existing parts.
    expect(index.resolve([c, a, streamed], 'tool-1')?.id).toBe('tool-1');
    expect(index.resolve([c, a, streamed], 'text-1')?.id).toBe('text-1');

    // Deletion makes a part vanish, and reordering keeps the rest resolvable.
    expect(index.resolve([a, streamed], 'text-1')).toBeNull();
    expect(index.resolve([streamed, a], 'tool-1')?.id).toBe('tool-1');
    expect(index.resolve([], 'tool-1')).toBeNull();
  });

  it('handles same-reference snapshots and in-place tail updates', () => {
    const index = createPartByIdIndex();
    const head = makeMessage([makeToolPart()]);
    const tail = makeMessage([makeReasoningPart('before')]);
    const messages = [head, tail];

    const before = index.resolve(messages, 'r1');
    expect(before?.type).toBe('reasoning');
    expect(index.resolve(messages, 'r1')).toBe(before);

    tail.parts = [makeReasoningPart('after')];
    const after = index.resolve(messages, 'r1');
    expect(after).toEqual(tail.parts[0]);
    expect(after).not.toBe(before);
  });

  it('does not rescan unchanged messages during tail streaming updates', () => {
    const index = createPartByIdIndex();
    const unchangedParts = [makeTextPart()];
    let unchangedReads = 0;
    const unchanged = makeMessage(unchangedParts);
    Object.defineProperty(unchanged, 'parts', {
      configurable: true,
      get() {
        unchangedReads += 1;
        return unchangedParts;
      },
    });
    const tail = makeMessage([makeReasoningPart('one')]);
    const messages = [unchanged, tail];

    expect(index.resolve(messages, 'r1')?.type).toBe('reasoning');
    const readsAfterOpen = unchangedReads;

    const streamedTail = makeMessage([makeReasoningPart('two')]);
    expect(index.resolve([unchanged, streamedTail], 'r1')).toEqual(streamedTail.parts[0]);
    expect(unchangedReads).toBe(readsAfterOpen);

    index.clear();
    expect(index.resolve([unchanged, streamedTail], 'r1')).toEqual(streamedTail.parts[0]);
    expect(unchangedReads).toBeGreaterThan(readsAfterOpen);
  });
});

/** A prefixless, non-translatable title: reasoning and the non-tool fallback. */
function untranslated(text: string): PartDetailTitle {
  return { prefix: null, text, translatable: false };
}

describe('getPartDetailTitle', () => {
  beforeEach(() => {
    getToolDisplay.mockReset();
  });

  it('translates the row subtitle under the display title prefix and carries its provenance', () => {
    getToolDisplay.mockReturnValue({ title: 'bash', subtitle: 'echo hi', translatable: true });
    expect(getPartDetailTitle(makeToolPart())).toEqual({
      prefix: 'bash',
      text: 'echo hi',
      translatable: true,
    });
    expect(getToolDisplay).toHaveBeenCalledWith(expect.anything(), { includeBadge: false });
    getToolDisplay.mockReturnValue({ title: 'glob', translatable: false });
    expect(getPartDetailTitle(makeToolPart({ tool: 'glob' }))).toEqual(untranslated('glob'));
  });

  it('shows the tool title once when the row subtitle repeats it', () => {
    // Unknown tools that report their own id as the title repeat the same
    // string in title and subtitle; the header must not read `id: id`.
    getToolDisplay.mockReturnValue({
      title: 'deploy_script',
      subtitle: 'deploy_script',
      translatable: false,
    });
    expect(getPartDetailTitle(makeToolPart({ tool: 'deploy_script' }))).toEqual(
      untranslated('deploy_script')
    );
  });

  it('falls back to the tool title when the row subtitle is empty', () => {
    // A bash call whose `description` is '' projects an empty subtitle; the
    // header must show the tool title rather than a blank.
    getToolDisplay.mockReturnValue({ title: 'bash', subtitle: '', translatable: true });
    expect(getPartDetailTitle(makeToolPart())).toEqual(untranslated('bash'));
  });

  it('shows the label alone when the sheet body already shows the subtitle', () => {
    // The sent-file chip names the file, so the header keeps the label and
    // never repeats the name or the raw tool id.
    getToolDisplay.mockReturnValue({
      title: 'Sent file',
      subtitle: 'random.txt',
      translatable: true,
      headerTitleOnly: true,
    });
    expect(getPartDetailTitle(makeToolPart({ tool: 'send_file' }))).toEqual(
      untranslated('Sent file')
    );
  });

  it('keeps the file name in the header while a send is unfinished', () => {
    // The body renders no chip until the delivery completes, so the header is
    // the only place that names the file.
    getToolDisplay.mockReturnValue({
      title: 'Send file',
      subtitle: 'random.txt',
      translatable: true,
    });
    expect(getPartDetailTitle(makeToolPart({ tool: 'send_file' }))).toEqual({
      prefix: 'Send file',
      text: 'random.txt',
      translatable: true,
    });
  });

  it('never marks reasoning or other part types translatable', () => {
    expect(getPartDetailTitle(makeReasoningPart('reasoning', false))).toEqual(
      untranslated('Thinking')
    );
    expect(getPartDetailTitle(makeReasoningPart('reasoning', true))).toEqual(
      untranslated('Thought')
    );
    expect(getPartDetailTitle(makeTextPart())).toEqual(untranslated('Details'));
  });
});

const completedState: Extract<ToolPart['state'], { status: 'completed' }> = {
  status: 'completed',
  input: {},
  output: '',
  title: '',
  metadata: {},
  time: { start: 1, end: 2 },
};
const errorState: Extract<ToolPart['state'], { status: 'error' }> = {
  status: 'error',
  input: {},
  error: 'Failed',
  time: { start: 1, end: 2 },
};

describe('shouldCenterPartDetail', () => {
  it('uses a provided todo model without rebuilding it', () => {
    const buildTodo = vi.mocked(buildTodoListModel);
    buildTodo.mockClear();
    const part = makeToolPart({
      tool: 'todoread',
      state: {
        ...completedState,
        input: { todos: [{ content: 'Task', status: 'pending' }] },
      },
    });
    expect(
      shouldCenterPartDetail(part, false, { todoModel: { tasks: [], truncated: false } })
    ).toBe(true);
    expect(buildTodo).not.toHaveBeenCalled();
  });

  it('honors a provided null todo model without rebuilding it', () => {
    const buildTodo = vi.mocked(buildTodoListModel);
    buildTodo.mockClear();
    const part = makeToolPart({
      tool: 'todowrite',
      state: {
        ...errorState,
        input: { todos: [{ content: 'Task', status: 'pending' }] },
      },
    });
    expect(shouldCenterPartDetail(part, false, { todoModel: null })).toBe(true);
    expect(buildTodo).not.toHaveBeenCalled();
  });

  it('builds the todo model once when no model is provided', () => {
    const buildTodo = vi.mocked(buildTodoListModel);
    buildTodo.mockClear();
    const part = makeToolPart({
      tool: 'todoread',
      state: {
        ...completedState,
        input: { todos: [{ content: 'Task', status: 'pending' }] },
      },
    });
    expect(shouldCenterPartDetail(part, false)).toBe(false);
    expect(buildTodo).toHaveBeenCalledTimes(1);
  });

  it.each(['read', 'write', 'edit', 'bash', 'unknown-tool'])(
    'reads a %s part that arrived without an input as one with no arguments',
    tool => {
      const missing = JSON.parse('{"input":null}') as { input: Record<string, unknown> };
      const withoutInput = makeToolPart({ tool, state: { ...completedState, ...missing } });
      const withNoArguments = makeToolPart({ tool, state: { ...completedState, input: {} } });

      expect(shouldCenterPartDetail(withoutInput, false)).toBe(
        shouldCenterPartDetail(withNoArguments, false)
      );
    }
  );

  it('never centers a reasoning part', () => {
    expect(shouldCenterPartDetail(makeReasoningPart(''), false)).toBe(false);
  });

  it.each(['file.ts', 'file.md', 'file.mdx'])('centers only an empty read of %s', filePath => {
    for (const text of ['', 'content', ' ']) {
      const part = makeToolPart({
        tool: 'read',
        state: {
          ...completedState,
          input: { filePath },
          output: 'raw envelope',
          metadata: {
            display: {
              type: 'file',
              path: filePath,
              text,
              lineStart: 1,
              lineEnd: 0,
              totalLines: 0,
            },
          },
        },
      });
      expect(shouldCenterPartDetail(part, false)).toBe(text === '');
    }
  });

  it.each(['file.ts', 'file.md'])(
    'centers final empty writes of %s, including errors',
    filePath => {
      for (const state of [completedState, errorState]) {
        for (const content of ['', undefined, 42, 'body', ' ']) {
          const part = makeToolPart({
            tool: 'write',
            state: { ...state, input: { filePath, content } },
          });
          expect(shouldCenterPartDetail(part, false)).toBe(!content || content === 42);
        }
      }
    }
  );

  it.each(['todoread', 'todowrite'])('centers empty %s without a completed-status guard', tool => {
    const states: ToolPart['state'][] = [
      completedState,
      errorState,
      { status: 'pending', input: {}, raw: '' },
      { status: 'running', input: {}, time: { start: 1 } },
    ];
    for (const state of states) {
      for (const content of ['', ' ', 'Task']) {
        const part = makeToolPart({ tool, state: { ...state, input: { todos: [{ content }] } } });
        expect(shouldCenterPartDetail(part, false)).toBe(content.trim() === '');
      }
      expect(shouldCenterPartDetail(makeToolPart({ tool: 'write', state }), false)).toBe(
        state.status === 'completed' || state.status === 'error'
      );
    }
    expect(
      shouldCenterPartDetail(
        makeToolPart({ tool, state: { ...completedState, output: 'raw fallback' } }),
        false
      )
    ).toBe(false);
  });

  it.each(['glob', 'grep'])('centers only status-only %s results', tool => {
    for (const output of [
      'No files found',
      'Found 0 files',
      'No files found\n(Results truncated)',
    ]) {
      expect(
        shouldCenterPartDetail(makeToolPart({ tool, state: { ...completedState, output } }), false)
      ).toBe(true);
    }
    for (const output of ['Found 1 file\nfile.ts', 'raw fallback', '', ' ']) {
      expect(
        shouldCenterPartDetail(makeToolPart({ tool, state: { ...completedState, output } }), false)
      ).toBe(false);
    }
  });

  it.each(['image/png', 'application/pdf'])(
    'centers only unavailable %s attachments without other content',
    mime => {
      const attachment = {
        id: 'file-1',
        sessionID: 's1',
        messageID: 'm1',
        type: 'file' as const,
        mime,
        url: '',
      };
      const tool = mime === 'image/png' ? 'read' : 'send_file';
      const state = {
        ...completedState,
        attachments: [attachment],
        output: tool === 'read' ? 'Image read successfully' : '',
      };
      const part = makeToolPart({ tool, state });
      expect(shouldCenterPartDetail(part, false)).toBe(true);
      expect(shouldCenterPartDetail(part, true)).toBe(false);
      expect(
        shouldCenterPartDetail(
          makeToolPart({ tool: 'custom_tool', state: { ...state, input: { path: 'file' } } }),
          false
        )
      ).toBe(false);
      expect(
        shouldCenterPartDetail(
          makeToolPart({ tool: 'send_file', state: { ...state, output: 'result' } }),
          false
        )
      ).toBe(false);
    }
  );

  it('keeps an empty state inline beside available attachments', () => {
    const attachment = {
      id: 'file-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'file' as const,
      mime: 'image/png',
      url: '',
    };
    for (const tool of ['write', 'todoread', 'todowrite', 'glob', 'grep']) {
      const part = makeToolPart({
        tool,
        state: {
          ...completedState,
          input: { todos: [] },
          output: 'No files found',
          attachments: [attachment],
        },
      });
      expect(shouldCenterPartDetail(part, false)).toBe(true);
      expect(shouldCenterPartDetail(part, true)).toBe(false);
    }
  });
});

describe('shouldCenterPartDetail shared model options', () => {
  it('uses a provided read display without resolving the part again', () => {
    const part = makeToolPart({
      tool: 'read',
      state: {
        ...completedState,
        input: { filePath: 'src/main.ts' },
        output: 'raw envelope',
        metadata: {},
      },
    });
    const emptyDisplay = {
      path: 'src/main.ts',
      text: '',
      lineStart: 1,
      lineEnd: 0,
      totalLines: 0,
      truncated: false,
    };
    const contentDisplay = { ...emptyDisplay, text: 'content', lineEnd: 1, totalLines: 1 };
    expect(shouldCenterPartDetail(part, false, { readDisplay: emptyDisplay })).toBe(true);
    expect(shouldCenterPartDetail(part, false, { readDisplay: contentDisplay })).toBe(false);
    expect(shouldCenterPartDetail(part, false, { readDisplay: null })).toBe(false);
  });

  it('uses a provided todo model including a cached null result', () => {
    const part = makeToolPart({
      tool: 'todoread',
      state: { ...completedState, input: {}, output: '' },
    });
    expect(
      shouldCenterPartDetail(part, false, { todoModel: { tasks: [], truncated: false } })
    ).toBe(true);
    expect(
      shouldCenterPartDetail(part, false, {
        todoModel: { tasks: [{ content: 'Task', status: 'pending' }], truncated: false },
      })
    ).toBe(false);
    expect(shouldCenterPartDetail(part, false, { todoModel: null })).toBe(false);
  });
});

describe('shouldAutoFollowPartDetail', () => {
  it('returns false for a null part', () => {
    expect(shouldAutoFollowPartDetail(null)).toBe(false);
  });

  it('returns true for a streaming reasoning part', () => {
    expect(shouldAutoFollowPartDetail(makeReasoningPart('thinking', false))).toBe(true);
  });

  it('returns false for a completed reasoning part', () => {
    expect(shouldAutoFollowPartDetail(makeReasoningPart('thought', true))).toBe(false);
  });

  it('returns false for a running tool part', () => {
    const runningTool: ToolPart = {
      id: 'tool-1',
      sessionID: 's1',
      messageID: 'm1',
      type: 'tool',
      callID: 'call-tool-1',
      tool: 'bash',
      state: { status: 'running', input: { command: 'echo hi' }, time: { start: 1 } },
    };
    expect(shouldAutoFollowPartDetail(runningTool)).toBe(false);
  });
});

describe('shouldCenterPartDetail tolerant input projection', () => {
  it('keeps valid sibling fields when one field has the wrong type', () => {
    const writePart = makeToolPart({
      tool: 'write',
      state: { ...completedState, input: { filePath: 42, content: 'body' } },
    });
    expect(shouldCenterPartDetail(writePart, false)).toBe(false);

    const editPart = makeToolPart({
      tool: 'edit',
      state: { ...errorState, input: { oldString: 42, newString: 'new' } },
    });
    expect(shouldCenterPartDetail(editPart, false)).toBe(false);
  });
});
