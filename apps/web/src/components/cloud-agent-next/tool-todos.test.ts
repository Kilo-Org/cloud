import { SESSION_LIVE_TODO_STATUSES } from '@kilocode/session-ingest-contracts';
import * as z from 'zod';

import {
  getTodoPresentation,
  invalidateTodoPresentationCache,
  TODO_PRESENTATION_CACHE_MAX_ENTRIES,
  TODO_PRESENTATION_CACHE_TTL_MS,
} from './tool-todos';

const pending = { content: 'Pending task', status: 'pending', priority: 'medium' };
const completed = { content: 'Finished task', status: 'completed', priority: 'low' };
const active = { content: 'Active task', status: 'in_progress', priority: 'high' };
const cancelled = { content: 'Cancelled task', status: 'cancelled', priority: 'low' };

describe('getTodoPresentation', () => {
  it('uses the compact metadata view without deriving progress from the visible subset', () => {
    const changed = { ...active, changed: true };
    expect(
      getTodoPresentation([pending], {
        todos: [completed, active, pending, cancelled],
        view: { mode: 'compact', todos: [changed], hiddenBefore: 1, hiddenAfter: 2 },
      })
    ).toEqual({
      shown: [changed],
      completed: 1,
      total: 4,
      hiddenBefore: 1,
      hiddenAfter: 2,
    });
  });

  it('prefers metadata todos over stale input when no view is supplied', () => {
    expect(getTodoPresentation([pending], { todos: [completed] })).toEqual({
      shown: [completed],
      completed: 1,
      total: 1,
      hiddenBefore: 0,
      hiddenAfter: 0,
    });
  });

  it('uses input todos when metadata has no todo array', () => {
    expect(getTodoPresentation([pending, cancelled], { todos: 'invalid', view: {} })).toEqual({
      shown: [pending, cancelled],
      completed: 0,
      total: 2,
      hiddenBefore: 0,
      hiddenAfter: 0,
    });
  });

  it('respects explicitly empty metadata and view lists', () => {
    expect(getTodoPresentation([pending], { todos: [] })).toMatchObject({ shown: [], total: 0 });
    expect(getTodoPresentation([pending], { view: { mode: 'compact', todos: [] } })).toMatchObject({
      shown: [],
      total: 1,
    });
  });

  it('does not display hidden counts outside compact mode', () => {
    expect(
      getTodoPresentation([pending], {
        view: { mode: 'full', todos: [pending], hiddenBefore: 3, hiddenAfter: 4 },
      })
    ).toMatchObject({ shown: [pending], hiddenBefore: 0, hiddenAfter: 0 });
  });

  it('ignores invalid counts without revealing todos outside the supplied view', () => {
    expect(
      getTodoPresentation([pending, active, cancelled], {
        view: { mode: 'compact', todos: [active], hiddenBefore: -1, hiddenAfter: '2' },
      })
    ).toMatchObject({ shown: [active], hiddenBefore: 0, hiddenAfter: 0 });
  });

  it('retains valid statuses and high priority without requiring synthetic ids', () => {
    expect(getTodoPresentation([pending, active, completed, cancelled]).shown).toEqual([
      pending,
      active,
      completed,
      cancelled,
    ]);
  });

  it('accepts every status from the shared session contract', () => {
    const todos = SESSION_LIVE_TODO_STATUSES.map(status => ({ content: status, status }));
    expect(getTodoPresentation(todos).shown).toEqual(todos);
  });

  it('parses statuses through the shared contract schema at load time', async () => {
    let shown: unknown;
    await jest.isolateModulesAsync(async () => {
      try {
        jest.doMock('@kilocode/session-ingest-contracts', () => ({
          sessionLiveTodoStatusSchema: z.enum(['pending', 'archived'] as const).catch('pending'),
        }));
        const isolated = await import('./tool-todos');
        shown = isolated.getTodoPresentation([
          { content: 'new', status: 'archived' },
          { content: 'dropped', status: 'cancelled' },
        ]).shown;
      } finally {
        jest.dontMock('@kilocode/session-ingest-contracts');
      }
    });
    expect(shown).toEqual([
      { content: 'new', status: 'archived' },
      { content: 'dropped', status: 'pending' },
    ]);
  });

  it('normalizes unknown and missing statuses to pending while skipping malformed entries', () => {
    expect(
      getTodoPresentation([
        null,
        { content: { unsafe: true }, status: 'pending' },
        { content: 'Unknown status', status: 'unknown' },
        { content: 'Missing status' },
        active,
      ])
    ).toMatchObject({
      shown: [
        { content: 'Unknown status', status: 'pending' },
        { content: 'Missing status', status: 'pending' },
        active,
      ],
      total: 3,
    });
  });

  it.each([undefined, null, {}, 'invalid', []])('handles empty or invalid input: %j', input => {
    expect(getTodoPresentation(input)).toEqual({
      shown: [],
      completed: 0,
      total: 0,
      hiddenBefore: 0,
      hiddenAfter: 0,
    });
  });

  it('reuses parsed todos, counts, and views for the same input objects', () => {
    let todoFieldReads = 0;
    let viewFieldReads = 0;
    const readTodo = {
      get content() {
        todoFieldReads++;
        return 'Cached task';
      },
      status: 'completed',
    };
    const todos = [readTodo];
    const view = {
      get mode() {
        viewFieldReads++;
        return 'compact';
      },
      get todos() {
        viewFieldReads++;
        return [readTodo];
      },
      get hiddenBefore() {
        viewFieldReads++;
        return 1;
      },
      get hiddenAfter() {
        viewFieldReads++;
        return 2;
      },
    };
    const metadata = { todos, view };

    const first = getTodoPresentation([pending], metadata);
    const todosReadsAfterFirst = todoFieldReads;
    const viewReadsAfterFirst = viewFieldReads;
    expect(todosReadsAfterFirst).toBeGreaterThan(0);
    expect(viewReadsAfterFirst).toBeGreaterThan(0);

    const second = getTodoPresentation([pending], metadata);
    expect(todoFieldReads).toBe(todosReadsAfterFirst);
    expect(viewFieldReads).toBe(viewReadsAfterFirst);
    expect(second).toEqual(first);
    expect(second).toEqual({
      shown: [readTodo],
      completed: 1,
      total: 1,
      hiddenBefore: 1,
      hiddenAfter: 2,
    });
    expect(second.shown).toBe(first.shown);

    const inputTodos = [readTodo];
    const todosReadsBeforeInput = todoFieldReads;
    const inputFirst = getTodoPresentation(inputTodos);
    const inputSecond = getTodoPresentation(inputTodos);
    expect(todoFieldReads).toBe(todosReadsBeforeInput + 1);
    expect(inputSecond).toEqual(inputFirst);
    expect(inputSecond.shown).toBe(inputFirst.shown);
  });

  it('bounds cached inputs by evicting the oldest entry', () => {
    invalidateTodoPresentationCache();
    let reads = 0;
    const lists = Array.from({ length: TODO_PRESENTATION_CACHE_MAX_ENTRIES + 1 }, (_, index) => {
      const todo = {
        get content() {
          reads++;
          return `Task ${index}`;
        },
        status: 'pending',
      };
      return [todo];
    });

    for (const list of lists) getTodoPresentation(list);
    const readsAfterFill = reads;
    expect(readsAfterFill).toBe(lists.length);

    getTodoPresentation(lists[lists.length - 1]);
    expect(reads).toBe(readsAfterFill);

    getTodoPresentation(lists[0]);
    expect(reads).toBe(readsAfterFill + 1);
  });

  it('expires cached inputs after the cache TTL', () => {
    invalidateTodoPresentationCache();
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let reads = 0;
      const todo = {
        get content() {
          reads++;
          return 'Expiring task';
        },
        status: 'pending',
      };
      const todos = [todo];

      getTodoPresentation(todos);
      expect(reads).toBe(1);

      now += TODO_PRESENTATION_CACHE_TTL_MS - 1;
      getTodoPresentation(todos);
      expect(reads).toBe(1);

      now += 1;
      getTodoPresentation(todos);
      expect(reads).toBe(2);
    } finally {
      nowSpy.mockRestore();
      invalidateTodoPresentationCache();
    }
  });

  it('prunes expired entries when the cache is accessed', () => {
    invalidateTodoPresentationCache();
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const deleteSpy = jest.spyOn(Map.prototype, 'delete');
    try {
      const lists = Array.from({ length: 3 }, (_, index) => [
        { content: `Expired task ${index}`, status: 'pending' },
      ]);
      for (const list of lists) getTodoPresentation(list);

      const deletesBefore = deleteSpy.mock.calls.length;
      now += TODO_PRESENTATION_CACHE_TTL_MS;
      const fresh = [{ content: 'Fresh task', status: 'pending' }];
      getTodoPresentation(fresh);

      const deletedKeys = deleteSpy.mock.calls.slice(deletesBefore).map(([key]) => key);
      for (const list of lists) expect(deletedKeys).toContain(list);
    } finally {
      deleteSpy.mockRestore();
      nowSpy.mockRestore();
      invalidateTodoPresentationCache();
    }
  });

  it('reparses after explicit invalidation or an in-place list change', () => {
    invalidateTodoPresentationCache();
    let todoReads = 0;
    let viewReads = 0;
    const todo = {
      get content() {
        todoReads++;
        return 'Mutable task';
      },
      status: 'pending',
    };
    const todos = [todo];
    const view = {
      get mode() {
        viewReads++;
        return 'compact';
      },
      todos: [],
      hiddenBefore: 0,
      hiddenAfter: 0,
    };

    getTodoPresentation(todos, { view });
    expect(todoReads).toBe(1);
    expect(viewReads).toBe(1);

    todos.push({ content: 'Second task', status: 'completed' });
    expect(getTodoPresentation(todos, { view })).toMatchObject({ total: 2, completed: 1 });
    expect(todoReads).toBe(2);
    expect(viewReads).toBe(1);

    invalidateTodoPresentationCache();
    getTodoPresentation(todos, { view });
    expect(todoReads).toBe(3);
    expect(viewReads).toBe(2);

    todos[0] = {
      get content() {
        todoReads++;
        return 'Replaced task';
      },
      status: 'completed',
    };
    expect(getTodoPresentation(todos, { view })).toMatchObject({ completed: 2 });
    expect(todoReads).toBe(4);
  });
});
