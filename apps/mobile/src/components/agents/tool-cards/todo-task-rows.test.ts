// oxlint-disable max-lines
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';
import { act, TestRenderer } from '@/test/renderer';

import { type TodoTask } from '../tool-list-model';
import {
  nextTodoTaskMountCount,
  TODO_TASK_FIRST_PAINT_ROWS,
  TODO_TASK_MOUNT_BATCH_ROWS,
  TodoTaskRows,
} from './todo-task-rows';

const counts = vi.hoisted(() => ({
  bodyRenders: 0,
  selectableRenders: [] as string[],
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('@/components/ui/icons', () => ({
  Circle: 'Circle',
  CircleCheck: 'CircleCheck',
  CircleDot: 'CircleDot',
  CircleX: 'CircleX',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => {
    counts.bodyRenders += 1;
    return {
      good: '#278150',
      foreground: '#14130F',
      mutedForeground: '#6F6A61',
    };
  },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/selectable-text', async () => {
  const ReactModule = await import('react');
  return {
    SelectableText: ({
      children,
      className,
    }: Readonly<{ children: string; className?: string }>) => {
      counts.selectableRenders.push(children);
      return ReactModule.createElement('SelectableText', { className }, children);
    },
  };
});

beforeEach(() => {
  counts.bodyRenders = 0;
  counts.selectableRenders = [];
});

afterEach(() => {
  vi.useRealTimers();
});

function makeTask(overrides: Partial<TodoTask>): TodoTask {
  return { content: 'task', status: 'pending', ...overrides };
}

function makeTasks(count: number): TodoTask[] {
  return Array.from({ length: count }, (_, index) =>
    makeTask({ content: `task-${index}`, status: index % 2 === 0 ? 'pending' : 'completed' })
  );
}

function toElement(
  tasks: readonly TodoTask[],
  truncated = false,
  key?: string
): React.ReactElement {
  return React.createElement(TodoTaskRows, { key, tasks, truncated });
}

/**
 * Mount without letting the batch timers run: the synchronous act flushes the
 * mount effects but leaves a `setTimeout(0)` batch pending, so the caller sees
 * the component's first commit.
 */
function mountFirstCommit(
  tasks: readonly TodoTask[],
  truncated = false,
  key?: string
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(toElement(tasks, truncated, key));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function updateFirstCommit(
  renderer: TestRenderer.ReactTestRenderer,
  tasks: readonly TodoTask[],
  options: { truncated?: boolean; key?: string } = {}
): void {
  act(() => {
    renderer.update(toElement(tasks, options.truncated ?? false, options.key));
  });
}

async function tick(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function unmount(renderer: TestRenderer.ReactTestRenderer): void {
  act(() => {
    renderer.unmount();
  });
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => String(node.type) === type);
}

function mustFindByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance {
  const element = findByType(root, type)[0];
  if (!element) {
    throw new Error(`missing ${type} element`);
  }
  return element;
}

function rowElements(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return root.findAll(
    node =>
      String(node.type) === 'View' &&
      ((node.props as { className?: string }).className?.includes('border-b') ?? false)
  );
}

function selectableContents(root: TestRenderer.ReactTestInstance): string[] {
  return findByType(root, 'SelectableText').map(
    node => (node.props as { children?: string }).children ?? ''
  );
}

function truncatedMarkers(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return findByType(root, 'Text').filter(
    node =>
      (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
      'common.contentTruncated'
  );
}

describe('TodoTaskRows', () => {
  it('renders one row per task with a selectable text', () => {
    const renderer = mountFirstCommit([makeTask({}), makeTask({ content: 'second' })]);
    expect(rowElements(renderer.root)).toHaveLength(2);
    expect(findByType(renderer.root, 'SelectableText')).toHaveLength(2);
    unmount(renderer);
  });

  it('maps each status to its icon with the planned color', () => {
    const renderer = mountFirstCommit([
      makeTask({ content: 'done', status: 'completed' }),
      makeTask({ content: 'doing', status: 'in_progress' }),
      makeTask({ content: 'queued', status: 'pending' }),
      makeTask({ content: 'cancelled', status: 'cancelled' }),
    ]);

    const check = mustFindByType(renderer.root, 'CircleCheck');
    expect((check.props as { color?: string }).color).toBe('#278150');

    const dot = mustFindByType(renderer.root, 'CircleDot');
    expect((dot.props as { color?: string }).color).toBe('#14130F');

    const circle = mustFindByType(renderer.root, 'Circle');
    expect((circle.props as { color?: string }).color).toBe('#6F6A61');

    const x = mustFindByType(renderer.root, 'CircleX');
    expect((x.props as { color?: string }).color).toBe('#6F6A61');
    unmount(renderer);
  });

  it('renders a selectable text per status row in task order', () => {
    const renderer = mountFirstCommit([
      makeTask({ content: 'done', status: 'completed' }),
      makeTask({ content: 'doing', status: 'in_progress' }),
      makeTask({ content: 'queued', status: 'pending' }),
      makeTask({ content: 'gone', status: 'cancelled' }),
    ]);
    expect(selectableContents(renderer.root)).toEqual(['done', 'doing', 'queued', 'gone']);
    unmount(renderer);
  });

  it('mutes and strikes through only cancelled tasks', () => {
    const renderer = mountFirstCommit([
      makeTask({ content: 'active', status: 'pending' }),
      makeTask({ content: 'gone', status: 'cancelled' }),
    ]);
    const texts = findByType(renderer.root, 'SelectableText');

    const active = texts[0];
    const cancelled = texts[1];
    if (!active || !cancelled) {
      throw new Error('missing SelectableText elements');
    }
    const activeClass = (active.props as { className?: string }).className ?? '';
    const cancelledClass = (cancelled.props as { className?: string }).className ?? '';

    expect(activeClass).not.toContain('line-through');
    expect(cancelledClass).toContain('line-through');
    expect(cancelledClass).toContain('text-muted-foreground');
    unmount(renderer);
  });

  it('shows the Truncated marker immediately when every task fits the first paint', () => {
    const renderer = mountFirstCommit(makeTasks(TODO_TASK_FIRST_PAINT_ROWS), true);
    expect(selectableContents(renderer.root)).toHaveLength(TODO_TASK_FIRST_PAINT_ROWS);
    expect(truncatedMarkers(renderer.root)).toHaveLength(1);
    expect((mustFindByType(renderer.root, 'Text').props as { children?: string }).children).toBe(
      'common.truncated'
    );
    unmount(renderer);
  });

  it('omits the Truncated marker when not truncated', () => {
    const renderer = mountFirstCommit([makeTask({})], false);
    expect(truncatedMarkers(renderer.root)).toHaveLength(0);
    unmount(renderer);
  });

  it('bounds the first commit to TODO_TASK_FIRST_PAINT_ROWS rows', () => {
    const renderer = mountFirstCommit(makeTasks(100));
    expect(selectableContents(renderer.root)).toEqual(
      Array.from({ length: TODO_TASK_FIRST_PAINT_ROWS }, (_, index) => `task-${index}`)
    );
    unmount(renderer);
  });

  it('mounts remaining rows in original order in bounded batches', async () => {
    const total = 75;
    const renderer = mountFirstCommit(makeTasks(total));

    const history = [selectableContents(renderer.root).length];
    expect(history[0]).toBe(TODO_TASK_FIRST_PAINT_ROWS);

    for (let guard = 0; guard < 20 && (history.at(-1) ?? 0) < total; guard += 1) {
      // eslint-disable-next-line no-await-in-loop -- one tick per bounded mount batch
      await tick();
      const contents = selectableContents(renderer.root);
      expect(contents).toEqual(Array.from({ length: contents.length }, (_, i) => `task-${i}`));
      history.push(contents.length);
    }

    expect(history.at(-1)).toBe(total);
    for (const [index, mounted] of history.entries()) {
      const previous = index === 0 ? 0 : (history[index - 1] ?? 0);
      expect(mounted - previous).toBeLessThanOrEqual(
        index === 0 ? TODO_TASK_FIRST_PAINT_ROWS : TODO_TASK_MOUNT_BATCH_ROWS
      );
    }
    expect(new Set(selectableContents(renderer.root)).size).toBe(total);
    unmount(renderer);
  });

  it('defers the Truncated marker for a large list until every row is mounted', async () => {
    const total = 100;
    const renderer = mountFirstCommit(makeTasks(total), true);
    expect(truncatedMarkers(renderer.root)).toHaveLength(0);

    for (
      let guard = 0;
      guard < 20 && selectableContents(renderer.root).length < total;
      guard += 1
    ) {
      // eslint-disable-next-line no-await-in-loop -- one tick per bounded mount batch
      await tick();
      if (selectableContents(renderer.root).length < total) {
        expect(truncatedMarkers(renderer.root)).toHaveLength(0);
      }
    }
    expect(selectableContents(renderer.root)).toHaveLength(total);
    expect(truncatedMarkers(renderer.root)).toHaveLength(1);
    unmount(renderer);
  });

  it('skips the body and selectable reconciliation for a semantically unchanged publish', () => {
    const tasks = makeTasks(4);
    const renderer = mountFirstCommit(tasks);
    const bodyRenders = counts.bodyRenders;
    const selectableRenders = counts.selectableRenders.length;

    updateFirstCommit(
      renderer,
      tasks.map(task => makeTask({ ...task }))
    );

    expect(counts.bodyRenders).toBe(bodyRenders);
    expect(counts.selectableRenders).toHaveLength(selectableRenders);
    expect(selectableContents(renderer.root)).toEqual(tasks.map(task => task.content));
    unmount(renderer);
  });

  it('re-renders only the row whose task changed', () => {
    const tasks = makeTasks(4);
    const renderer = mountFirstCommit(tasks);
    counts.bodyRenders = 0;
    counts.selectableRenders = [];

    const nextTasks = tasks.map(task => makeTask({ ...task }));
    nextTasks[1] = makeTask({ content: 'changed', status: 'completed' });
    updateFirstCommit(renderer, nextTasks);

    expect(counts.bodyRenders).toBe(1);
    expect(counts.selectableRenders).toEqual(['changed']);
    expect(selectableContents(renderer.root)).toEqual(['task-0', 'changed', 'task-2', 'task-3']);
    unmount(renderer);
  });

  it('re-renders only the row whose status changed', () => {
    const tasks = makeTasks(4);
    const renderer = mountFirstCommit(tasks);
    counts.selectableRenders = [];

    const nextTasks = tasks.map(task => makeTask({ ...task }));
    nextTasks[2] = makeTask({ content: 'task-2', status: 'cancelled' });
    updateFirstCommit(renderer, nextTasks);

    expect(counts.selectableRenders).toEqual(['task-2']);
    expect(selectableContents(renderer.root)).toEqual(['task-0', 'task-1', 'task-2', 'task-3']);
    unmount(renderer);
  });

  it('resets the mounted row budget when remounted for a new part key', async () => {
    const renderer = mountFirstCommit(makeTasks(100), false, 'part-a');
    await tick();
    await tick();
    expect(selectableContents(renderer.root).length).toBeGreaterThan(TODO_TASK_FIRST_PAINT_ROWS);

    updateFirstCommit(renderer, makeTasks(100), { key: 'part-b' });
    expect(selectableContents(renderer.root)).toEqual(
      Array.from({ length: TODO_TASK_FIRST_PAINT_ROWS }, (_, index) => `task-${index}`)
    );
    unmount(renderer);
  });

  it('clears the pending batch timer on unmount', () => {
    vi.useFakeTimers();
    const renderer = mountFirstCommit(makeTasks(200));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount(renderer);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clamps the next mount count to the total row count', () => {
    expect(nextTodoTaskMountCount(20, 100)).toBe(20 + TODO_TASK_MOUNT_BATCH_ROWS);
    expect(nextTodoTaskMountCount(20, 25)).toBe(25);
  });
});
