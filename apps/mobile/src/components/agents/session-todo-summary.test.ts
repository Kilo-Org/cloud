/* oxlint-disable max-lines -- caching, bounds, and tracker regressions share one fixture set. */
import { type Part, type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';
import type * as ToolListModelModule from './tool-list-model';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { assistantMessage } from './message-bubble-test-utils';
import {
  clearSessionTodoSummaryCache,
  createSessionTodoSummaryTracker,
  selectSessionTodoSummary,
  SESSION_TODO_SUMMARY_CACHE_MAX_ENTRIES,
  SESSION_TODO_SUMMARY_CACHE_TTL_MS,
} from './session-todo-summary';
import { buildTodoListModel, type TodoTask } from './tool-list-model';

vi.mock('./tool-list-model', async importOriginal => {
  const actual = await importOriginal<typeof ToolListModelModule>();
  return { ...actual, buildTodoListModel: vi.fn(actual.buildTodoListModel) };
});

type Todo = { content: string; status: string };

function todoWrite(
  id: string,
  todos: Todo[],
  status: 'completed' | 'error' = 'completed'
): ToolPart {
  const base = {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: id,
  } as const;
  if (status === 'error') {
    return {
      ...base,
      tool: 'todowrite',
      state: { status: 'error', input: { todos }, error: 'failed', time: { start: 0, end: 1 } },
    };
  }
  return {
    ...base,
    tool: 'todowrite',
    state: {
      status: 'completed',
      input: { todos },
      output: '',
      title: 'todowrite',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
}

function textPart(id: string, text: string): Part {
  return { id, sessionID: 'session-1', messageID: 'message-1', type: 'text', text };
}

function message(id: string, parts: Part[]): StoredMessage {
  return { info: assistantMessage(id).info, parts };
}

function countedPartsMessage(
  id: string,
  parts: Part[]
): { message: StoredMessage; reads: () => number } {
  const base = assistantMessage(id);
  let reads = 0;
  const counted: StoredMessage = { info: base.info, parts: [] };
  Object.defineProperty(counted, 'parts', {
    get() {
      reads += 1;
      return parts;
    },
    enumerable: true,
  });
  return { message: counted, reads: () => reads };
}

function countedTask(
  content: string,
  status: TodoTask['status'],
  reads: Map<string, number>
): TodoTask {
  const task: TodoTask = { content, status };
  Object.defineProperty(task, 'status', {
    get() {
      reads.set(content, (reads.get(content) ?? 0) + 1);
      return status;
    },
    enumerable: true,
  });
  return task;
}

function countedRows(rows: StoredMessage[], onRead: (index: number) => void): StoredMessage[] {
  return new Proxy(rows, {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        const index = Number(property);
        if (Number.isInteger(index) && index >= 0) {
          onRead(index);
        }
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

const parseSpy = vi.mocked(buildTodoListModel);

beforeEach(() => {
  clearSessionTodoSummaryCache();
  parseSpy.mockClear();
});

describe('selectSessionTodoSummary', () => {
  it('returns null without a todowrite', () => {
    expect(selectSessionTodoSummary([message('m1', [])])).toBeNull();
  });

  it('uses only the latest todowrite and skips a failed one', () => {
    const summary = selectSessionTodoSummary([
      message('m1', [todoWrite('old', [{ content: 'old task', status: 'pending' }])]),
      message('m2', [
        todoWrite('new', [
          { content: 'done', status: 'completed' },
          { content: 'now', status: 'in_progress' },
        ]),
        todoWrite('failed', [{ content: 'never applied', status: 'pending' }], 'error'),
      ]),
    ]);
    expect(summary).toEqual({
      partId: 'new',
      completed: 1,
      total: 2,
      current: { content: 'now', status: 'in_progress' },
    });
  });

  it('drops cancelled tasks from the total and falls back to the first pending task', () => {
    const summary = selectSessionTodoSummary([
      message('m1', [
        todoWrite('list', [
          { content: 'done', status: 'completed' },
          { content: 'dropped', status: 'cancelled' },
          { content: 'next', status: 'pending' },
          { content: 'later', status: 'pending' },
        ]),
      ]),
    ]);
    expect(summary).toMatchObject({
      completed: 1,
      total: 3,
      current: { content: 'next', status: 'pending' },
    });
  });

  it('returns null when the latest list has no open task', () => {
    const summary = selectSessionTodoSummary([
      message('m1', [todoWrite('old', [{ content: 'open', status: 'pending' }])]),
      message('m2', [
        todoWrite('new', [
          { content: 'done', status: 'completed' },
          { content: 'dropped', status: 'cancelled' },
        ]),
      ]),
    ]);
    expect(summary).toBeNull();
  });
});

describe('session todo caching', () => {
  it('reuses cached message and part outcomes across streaming updates', () => {
    const latestPart = todoWrite('latest', [
      { content: 'done', status: 'completed' },
      { content: 'now', status: 'in_progress' },
    ]);
    const { message: earlier, reads } = countedPartsMessage('m2', [latestPart]);
    const first = [
      message('m1', [todoWrite('old', [{ content: 'old task', status: 'pending' }])]),
      earlier,
    ];

    const firstSummary = selectSessionTodoSummary(first);
    expect(firstSummary).toMatchObject({ partId: 'latest' });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(1);

    const withTail = [...first, message('m3', [textPart('t1', 'hello')])];
    expect(selectSessionTodoSummary(withTail)).toEqual(firstSummary);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(1);

    const streamOne = message('m4', [latestPart, textPart('s1', 'a')]);
    expect(selectSessionTodoSummary([...first, streamOne])).toMatchObject({ partId: 'latest' });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    const streamTwo = message('m4', [latestPart, textPart('s2', 'ab')]);
    expect(selectSessionTodoSummary([...first, streamTwo])).toMatchObject({ partId: 'latest' });
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it('counts completed, total, and current in one pass over the task statuses', () => {
    const reads = new Map<string, number>();
    const tasks = [
      countedTask('done', 'completed', reads),
      countedTask('now', 'in_progress', reads),
      countedTask('next', 'pending', reads),
      countedTask('dropped', 'cancelled', reads),
    ];
    parseSpy.mockReturnValueOnce({ tasks, truncated: false });

    const summary = selectSessionTodoSummary([
      message('m1', [todoWrite('list', [{ content: 'placeholder', status: 'pending' }])]),
    ]);

    expect([...reads.values()]).toEqual([1, 1, 1, 1]);
    expect(summary?.partId).toBe('list');
    expect(summary?.completed).toBe(1);
    expect(summary?.total).toBe(3);
    expect(summary?.current).toBe(tasks[1]);
  });

  it('invalidates cached outcomes through clearSessionTodoSummaryCache', () => {
    const msg = message('m1', [todoWrite('list', [{ content: 'open', status: 'pending' }])]);
    selectSessionTodoSummary([msg]);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    clearSessionTodoSummaryCache();
    selectSessionTodoSummary([msg]);
    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it('expires message and part outcomes after the TTL with one clock read per selection', () => {
    let now = 1_000_000;
    let clockReads = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      clockReads += 1;
      return now;
    });
    try {
      const part = todoWrite('list', [{ content: 'open', status: 'pending' }]);
      const msg = message('m1', [part]);

      const beforeFirst = clockReads;
      selectSessionTodoSummary([msg]);
      const firstDelta = clockReads - beforeFirst;
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(firstDelta).toBe(1);

      const beforeSecond = clockReads;
      selectSessionTodoSummary([msg]);
      const secondDelta = clockReads - beforeSecond;
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(secondDelta).toBe(1);

      now += SESSION_TODO_SUMMARY_CACHE_TTL_MS;
      selectSessionTodoSummary([msg]);
      expect(parseSpy).toHaveBeenCalledTimes(2);

      now += SESSION_TODO_SUMMARY_CACHE_TTL_MS;
      selectSessionTodoSummary([message('m2', [part])]);
      expect(parseSpy).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds the per-message and per-part caches to their maximum size', () => {
    const firstPart = todoWrite('part-0', [{ content: 'task 0', status: 'pending' }]);
    const { message: firstMessage, reads } = countedPartsMessage('m-0', [firstPart]);
    selectSessionTodoSummary([firstMessage]);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(1);

    for (let index = 1; index <= SESSION_TODO_SUMMARY_CACHE_MAX_ENTRIES; index += 1) {
      selectSessionTodoSummary([
        message(`m-${index}`, [
          todoWrite(`part-${index}`, [{ content: `task ${index}`, status: 'pending' }]),
        ]),
      ]);
    }
    expect(parseSpy).toHaveBeenCalledTimes(SESSION_TODO_SUMMARY_CACHE_MAX_ENTRIES + 1);

    // A fresh message key around the oldest part proves the part cache evicted it.
    selectSessionTodoSummary([message('fresh', [firstPart])]);
    expect(parseSpy).toHaveBeenCalledTimes(SESSION_TODO_SUMMARY_CACHE_MAX_ENTRIES + 2);

    // The oldest message key was evicted too, so its parts are read again.
    selectSessionTodoSummary([firstMessage]);
    expect(reads()).toBe(2);
  });
});

describe('createSessionTodoSummaryTracker', () => {
  it('skips unchanged rows and reuses the anchor during streaming updates', () => {
    const tracker = createSessionTodoSummaryTracker();
    const anchorPart = todoWrite('anchor', [{ content: 'now', status: 'in_progress' }]);
    const { message: anchorMessage, reads } = countedPartsMessage('m2', [anchorPart]);
    const first = [
      message('m0', [todoWrite('old', [{ content: 'old task', status: 'pending' }])]),
      anchorMessage,
    ];

    expect(tracker.select(first)).toMatchObject({ partId: 'anchor' });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // The tracker keeps the anchor outcome itself; clearing the shared caches
    // proves the update does not fall back to a full rescan.
    clearSessionTodoSummaryCache();

    let messages = [...first, message('m3', [textPart('s0', '')])];
    expect(tracker.select(messages)).toMatchObject({ partId: 'anchor' });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(1);

    for (let index = 1; index <= 5; index += 1) {
      messages = [
        ...messages.slice(0, -1),
        message(`m3-${index}`, [textPart(`t${index}`, `chunk ${index}`)]),
      ];
      expect(tracker.select(messages)).toMatchObject({ partId: 'anchor' });
    }
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(1);
  });

  it('does not rescan rows before an unchanged anchor on streamed updates', () => {
    const tracker = createSessionTodoSummaryTracker();
    const anchorIndex = 12;
    const prefix = Array.from({ length: anchorIndex }, (_, index) =>
      message(`m-${index}`, [textPart(`t-${index}`, `row ${index}`)])
    );
    const baseRows = [
      ...prefix,
      message('anchor', [todoWrite('anchor', [{ content: 'now', status: 'in_progress' }])]),
    ];
    let prefixReads = 0;
    const onRead = (index: number) => {
      if (index < anchorIndex) {
        prefixReads += 1;
      }
    };

    expect(tracker.select(countedRows(baseRows, onRead))).toMatchObject({ partId: 'anchor' });

    for (let index = 0; index < 5; index += 1) {
      const next = countedRows(
        [...baseRows, message(`stream-${index}`, [textPart(`s-${index}`, `chunk ${index}`)])],
        onRead
      );
      prefixReads = 0;
      expect(tracker.select(next)).toMatchObject({ partId: 'anchor' });
      expect(prefixReads).toBe(0);
    }
  });

  it('reuses the anchor summary without rereading task statuses on streamed updates', () => {
    const tracker = createSessionTodoSummaryTracker();
    const statusReads = new Map<string, number>();
    const tasks = [
      countedTask('done', 'completed', statusReads),
      countedTask('now', 'in_progress', statusReads),
      countedTask('next', 'pending', statusReads),
    ];
    parseSpy.mockReturnValueOnce({ tasks, truncated: false });
    const baseRows = [
      message('m0', [todoWrite('old', [{ content: 'old task', status: 'pending' }])]),
      message('anchor', [todoWrite('anchor', [{ content: 'placeholder', status: 'pending' }])]),
    ];

    const initialSummary = tracker.select(baseRows);
    expect(initialSummary).toMatchObject({ partId: 'anchor' });
    expect([...statusReads.values()]).toEqual([1, 1, 1]);

    for (let index = 0; index < 5; index += 1) {
      const next = [
        ...baseRows,
        message(`stream-${index}`, [textPart(`s-${index}`, `chunk ${index}`)]),
      ];
      expect(tracker.select(next)).toEqual(initialSummary);
    }
    expect([...statusReads.values()]).toEqual([1, 1, 1]);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it('stays exact across status transitions, shadowing, edits, and session switches', () => {
    const tracker = createSessionTodoSummaryTracker();
    const oldMsg = message('m1', [todoWrite('old', [{ content: 'old task', status: 'pending' }])]);
    const latestMsg = message('m2', [
      todoWrite('latest', [{ content: 'new task', status: 'in_progress' }]),
    ]);
    const prepended = message('m0', []);

    expect(tracker.select([oldMsg, latestMsg])).toMatchObject({ partId: 'latest' });

    const failedLatest = message('m2', [
      todoWrite('latest', [{ content: 'new task', status: 'in_progress' }], 'error'),
    ]);
    expect(tracker.select([oldMsg, failedLatest])).toMatchObject({ partId: 'old' });

    const restoredLatest = message('m2', [
      todoWrite('latest', [{ content: 'new task', status: 'in_progress' }]),
    ]);
    expect(tracker.select([oldMsg, restoredLatest])).toMatchObject({ partId: 'latest' });

    const completedLatest = message('m2', [
      todoWrite('latest', [{ content: 'new task', status: 'completed' }]),
    ]);
    expect(tracker.select([oldMsg, completedLatest])).toBeNull();

    const reopenedLatest = message('m2', [
      todoWrite('latest', [{ content: 'new task', status: 'pending' }]),
    ]);
    expect(tracker.select([oldMsg, reopenedLatest])).toMatchObject({ partId: 'latest' });

    expect(tracker.select([oldMsg])).toMatchObject({ partId: 'old' });
    expect(tracker.select([prepended, oldMsg, latestMsg])).toMatchObject({ partId: 'latest' });

    const inserted = message('mid', [
      todoWrite('mid', [{ content: 'mid task', status: 'pending' }]),
    ]);
    expect(tracker.select([prepended, oldMsg, inserted, latestMsg])).toMatchObject({
      partId: 'latest',
    });
    expect(tracker.select([prepended, inserted, latestMsg])).toMatchObject({ partId: 'latest' });
    expect(tracker.select([prepended])).toBeNull();

    const other = message('other-1', [
      todoWrite('other', [{ content: 'other task', status: 'pending' }]),
    ]);
    expect(tracker.select([other])).toMatchObject({ partId: 'other' });
  });

  it('finds an appended todowrite when the previous transcript had none', () => {
    const tracker = createSessionTodoSummaryTracker();
    const first = message('m0', [textPart('t0', 'hello')]);
    expect(tracker.select([first])).toBeNull();
    const second = message('m1', [textPart('t1', 'still no todo')]);
    expect(tracker.select([first, second])).toBeNull();
    const todo = message('m2', [
      todoWrite('first', [{ content: 'first task', status: 'pending' }]),
    ]);
    expect(tracker.select([first, second, todo])).toMatchObject({ partId: 'first' });
  });
});
