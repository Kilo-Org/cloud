import { SESSION_LIVE_TODO_STATUSES } from '@kilocode/session-ingest-contracts';

import { getTodoPresentation } from './tool-todos';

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

  it('builds its status schema from the shared contract at load time', async () => {
    let shown: unknown;
    await jest.isolateModulesAsync(async () => {
      try {
        jest.doMock('@kilocode/session-ingest-contracts', () => ({
          SESSION_LIVE_TODO_STATUSES: ['pending', 'archived'] as const,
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
    expect(shown).toEqual([{ content: 'new', status: 'archived' }]);
  });

  it('skips malformed entries without discarding valid neighboring todos', () => {
    expect(
      getTodoPresentation([
        null,
        { content: { unsafe: true }, status: 'pending' },
        { content: 'Unknown status', status: 'unknown' },
        active,
      ])
    ).toMatchObject({ shown: [active], total: 1 });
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
});
