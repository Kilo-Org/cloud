import type { AssistantMessage } from '@/types/opencode';
import type { Part, StoredMessage, ToolPart } from './types';
import * as todoPresentation from './tool-todos';
import {
  clearCurrentTodosCache,
  CURRENT_TODOS_CACHE_TTL_MS,
  CURRENT_TODOS_PRESENTATION_CACHE_MAX_ENTRIES,
  findLatestTodoPart,
  getCurrentTodos,
  getCurrentTodosForPart,
  scanCurrentTodos,
} from './current-todos';

jest.mock('./tool-todos', () => {
  const actual = jest.requireActual('./tool-todos') as {
    getTodoPresentation: (...args: unknown[]) => unknown;
  };
  return {
    ...actual,
    getTodoPresentation: jest.fn((...args: unknown[]) => actual.getTodoPresentation(...args)),
  };
});

function toolPart(id: string, state: ToolPart['state'], tool = 'todowrite'): ToolPart {
  return {
    id,
    sessionID: 'ses-1',
    messageID: 'message-1',
    type: 'tool',
    callID: `call-${id}`,
    tool,
    state,
  };
}

function completedPart(id: string, todos: unknown, metadata: Record<string, unknown> = {}) {
  return toolPart(id, {
    status: 'completed',
    input: { todos },
    output: '',
    title: 'todowrite',
    metadata,
    time: { start: 1, end: 2 },
  });
}

function runningPart(id: string, todos: unknown) {
  return toolPart(id, {
    status: 'running',
    input: { todos },
    time: { start: 1 },
  });
}

function message(id: string, parts: Part[], sessionID = 'ses-1'): StoredMessage {
  const info: AssistantMessage = {
    id,
    sessionID,
    role: 'assistant',
    time: { created: 1, completed: 2 },
    parentID: 'user-1',
    modelID: 'test-model',
    providerID: 'test-provider',
    mode: 'code',
    agent: 'test-agent',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  return { info, parts };
}

const pending = { content: 'Pending task', status: 'pending', priority: 'medium' };
const active = { content: 'Active task', status: 'in_progress', priority: 'high' };
const done = { content: 'Finished task', status: 'completed', priority: 'low' };

beforeEach(() => {
  clearCurrentTodosCache();
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('getCurrentTodos', () => {
  it('returns the latest native todowrite list from chat history', () => {
    const messages = [
      message('m1', [completedPart('p1', [pending, active])]),
      message('m2', [completedPart('p2', [pending, active, done])]),
    ];

    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p2',
      shown: [pending, active, done],
      completed: 1,
      total: 3,
      hiddenBefore: 0,
      hiddenAfter: 0,
    });
  });

  it('replays the latest todowrite inside a multi-part assistant message', () => {
    const messages = [
      message('m1', [
        { id: 'text-1', sessionID: 'ses-1', messageID: 'm1', type: 'text', text: 'working' },
        completedPart('p1', [pending]),
        completedPart('p2', [active]),
      ]),
    ];

    expect(getCurrentTodos(messages)?.shown).toEqual([active]);
  });

  it('prefers the compact metadata view for the visible subset', () => {
    const changed = { ...active, changed: true };
    const messages = [
      message('m1', [
        completedPart('p1', [pending], {
          todos: [done, active, pending],
          view: { mode: 'compact', todos: [changed], hiddenBefore: 1, hiddenAfter: 1 },
        }),
      ]),
    ];

    expect(getCurrentTodos(messages)).toMatchObject({
      shown: [changed],
      completed: 1,
      total: 3,
      hiddenBefore: 1,
      hiddenAfter: 1,
    });
  });

  it('uses optimistic input while the native todowrite is still running', () => {
    const messages = [message('m1', [runningPart('p1', [active])])];

    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p1',
      shown: [active],
      total: 1,
    });
  });

  it('ignores error todowrite parts and falls back to the last applied list', () => {
    const messages = [
      message('m1', [completedPart('p1', [pending])]),
      message('m2', [
        toolPart('p2', {
          status: 'error',
          input: { todos: [done] },
          error: 'boom',
          time: { start: 1, end: 2 },
        }),
      ]),
    ];

    expect(getCurrentTodos(messages)?.shown).toEqual([pending]);
  });

  it('keeps each chat isolated to the messages it is given', () => {
    const chatA = [message('a', [completedPart('p1', [pending])])];
    const chatB = [message('b', [completedPart('p2', [done])])];

    expect(getCurrentTodos(chatA)?.shown).toEqual([pending]);
    expect(getCurrentTodos(chatB)?.shown).toEqual([done]);
  });

  it('returns null without a native todowrite list or with malformed input', () => {
    expect(getCurrentTodos([])).toBeNull();
    expect(getCurrentTodos([message('m1', [completedPart('p1', [])])])).toMatchObject({
      total: 0,
    });
    expect(getCurrentTodos([message('m1', [completedPart('p1', null)])])).toBeNull();
    expect(
      getCurrentTodos([
        message('m1', [
          toolPart(
            'p1',
            {
              status: 'completed',
              input: {},
              output: '',
              title: 'read',
              metadata: {},
              time: { start: 1, end: 2 },
            },
            'read'
          ),
        ]),
      ])
    ).toBeNull();
  });
});

describe('incremental current todos', () => {
  const textPart = (id: string, messageID: string, text = 'streaming'): Part => ({
    id,
    sessionID: 'ses-1',
    messageID,
    type: 'text',
    text,
  });

  it('reuses the unchanged prefix and presentation across streaming deltas', () => {
    const spy = jest.mocked(todoPresentation.getTodoPresentation);
    const history = [message('m1', [textPart('t0', 'm1')])];
    const todoMessage = message('m2', [completedPart('p1', [pending, active])]);
    const todoPart = completedPart('p2', [pending, active, done]);
    const streamMessage = message('m3', [todoPart]);

    expect(scanCurrentTodos([...history, todoMessage, streamMessage])).toMatchObject({
      sourcePartId: 'p2',
      shown: [pending, active, done],
    });
    expect(spy).toHaveBeenCalledTimes(1);

    let streamed = streamMessage;
    for (let index = 0; index < 10; index++) {
      streamed = message('m3', [todoPart, textPart(`stream-${index}`, 'm3', `delta-${index}`)]);
      expect(scanCurrentTodos([...history, todoMessage, streamed])).toMatchObject({
        sourcePartId: 'p2',
        shown: [pending, active, done],
      });
    }

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('falls back to the last applied list when the tail todowrite transitions to error', () => {
    const first = message('m1', [completedPart('p1', [pending])]);
    const running = message('m2', [runningPart('p2', [done])]);

    expect(scanCurrentTodos([first, running])?.shown).toEqual([done]);

    const errored = message('m2', [
      toolPart('p2', {
        status: 'error',
        input: { todos: [done] },
        error: 'boom',
        time: { start: 1, end: 2 },
      }),
    ]);

    expect(scanCurrentTodos([first, errored])).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });
  });

  it('handles prepended older messages, truncation, part removal, and session switches', () => {
    const older = message('older', [completedPart('p0', [done])]);
    const first = message('m1', [completedPart('p1', [pending])]);
    const second = message('m2', [completedPart('p2', [active])]);

    expect(scanCurrentTodos([first, second])?.shown).toEqual([active]);
    expect(scanCurrentTodos([older, first, second])?.shown).toEqual([active]);
    expect(scanCurrentTodos([first, second])?.shown).toEqual([active]);
    expect(scanCurrentTodos([first])?.shown).toEqual([pending]);

    const removed = message('m1', [textPart('t-removed', 'm1')]);
    expect(scanCurrentTodos([removed])).toBeNull();

    const otherSession = message('m1', [completedPart('p-other', [done])], 'ses-2');
    expect(scanCurrentTodos([otherSession])?.shown).toEqual([done]);
    expect(scanCurrentTodos([first])?.shown).toEqual([pending]);
  });

  it('recomputes when a resolved todo part is replaced in place', () => {
    const todo = completedPart('p1', [pending]);
    const text = textPart('t1', 'm1');
    const history = message('m1', [todo, text]);

    expect(scanCurrentTodos([history])?.sourcePartId).toBe('p1');

    history.parts[0] = completedPart('p2', [active]);
    expect(scanCurrentTodos([history])).toMatchObject({
      sourcePartId: 'p2',
      shown: [active],
    });
  });

  it('validates cached values against part state and metadata references', () => {
    const part = completedPart('p1', [pending]);
    const initial = getCurrentTodosForPart(part);
    expect(initial?.shown).toEqual([pending]);
    expect(getCurrentTodosForPart(part)).toBe(initial);

    const updatedState: ToolPart['state'] = {
      status: 'completed',
      input: { todos: [done] },
      output: '',
      title: 'todowrite',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    part.state = updatedState;
    const updated = getCurrentTodosForPart(part);
    expect(updated?.shown).toEqual([done]);
    expect(updated).not.toBe(initial);

    if (updatedState.status === 'completed') {
      updatedState.metadata = { todos: [active] };
    }
    expect(getCurrentTodosForPart(part)?.shown).toEqual([active]);

    const found = findLatestTodoPart([message('m1', [part])]);
    expect(found).toBe(part);
  });

  it('expires cached presentations after the TTL and supports explicit invalidation', () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const spy = jest.mocked(todoPresentation.getTodoPresentation);
    const part = completedPart('p1', [pending]);

    expect(getCurrentTodosForPart(part)?.shown).toEqual([pending]);
    expect(getCurrentTodosForPart(part)?.shown).toEqual([pending]);
    expect(spy).toHaveBeenCalledTimes(1);

    now += CURRENT_TODOS_CACHE_TTL_MS + 1;
    expect(getCurrentTodosForPart(part)?.shown).toEqual([pending]);
    expect(spy).toHaveBeenCalledTimes(2);

    clearCurrentTodosCache();
    expect(getCurrentTodosForPart(part)?.shown).toEqual([pending]);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('bounds the presentation cache with LRU eviction', () => {
    const spy = jest.mocked(todoPresentation.getTodoPresentation);
    const parts = Array.from(
      { length: CURRENT_TODOS_PRESENTATION_CACHE_MAX_ENTRIES + 1 },
      (_, index) => completedPart(`p${index}`, [pending])
    );

    for (const part of parts) {
      getCurrentTodosForPart(part);
    }
    expect(spy).toHaveBeenCalledTimes(parts.length);

    const last = parts[parts.length - 1];
    getCurrentTodosForPart(last);
    expect(spy).toHaveBeenCalledTimes(parts.length);

    getCurrentTodosForPart(parts[0]);
    expect(spy).toHaveBeenCalledTimes(parts.length + 1);
  });
});
