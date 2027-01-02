import { memo, useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { Circle, CircleCheck, CircleDot, CircleX } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';

import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

import { type TodoTask } from '../tool-list-model';

type TodoTaskRowsProps = {
  tasks: readonly TodoTask[];
  truncated?: boolean;
};

/**
 * Task rows `TodoTaskRows` mounts in its first commit. The list may retain up
 * to 500 tasks, and each row mounts a native multiline `SelectableText`, so a
 * large list paints a screen-sized front first and appends the rest in bounded
 * batches (see `TodoTaskRows`).
 */
export const TODO_TASK_FIRST_PAINT_ROWS = 20;

/** Task rows added per bounded batch after the first paint. */
export const TODO_TASK_MOUNT_BATCH_ROWS = 20;

/** The mount count after one more bounded batch, never past `totalRows`. */
export function nextTodoTaskMountCount(mountedRows: number, totalRows: number): number {
  return Math.min(mountedRows + TODO_TASK_MOUNT_BATCH_ROWS, totalRows);
}

const STATUS_ICON = {
  completed: CircleCheck,
  in_progress: CircleDot,
  pending: Circle,
  cancelled: CircleX,
} as const;

type TodoTaskColors = ReturnType<typeof useThemeColors>;

function iconColorFor(status: TodoTask['status'], colors: TodoTaskColors): string {
  if (status === 'completed') {
    return colors.good;
  }
  if (status === 'in_progress') {
    return colors.foreground;
  }
  return colors.mutedForeground;
}

type TodoTaskRowProps = {
  task: TodoTask;
  colors: TodoTaskColors;
};

function sameTaskRowColors(a: TodoTaskColors, b: TodoTaskColors): boolean {
  return (
    a.good === b.good && a.foreground === b.foreground && a.mutedForeground === b.mutedForeground
  );
}

/**
 * One row: a per-status icon, selectable text, and muted line-through styling
 * for cancelled tasks. Memoized on the task's content/status and the icon inks
 * so a fresh task model that changed another row keeps this row's element tree.
 */
function TodoTaskRowImpl({ task, colors }: Readonly<TodoTaskRowProps>) {
  const Icon = STATUS_ICON[task.status];
  return (
    <View className="flex-row items-center gap-2 border-b border-hair-soft px-2 py-1.5">
      <Icon size={16} color={iconColorFor(task.status, colors)} />
      <SelectableText
        className={cn(
          'flex-1 text-sm',
          task.status === 'cancelled' && 'text-muted-foreground line-through'
        )}
      >
        {task.content}
      </SelectableText>
    </View>
  );
}

const TodoTaskRow = memo(
  TodoTaskRowImpl,
  (previous, next) =>
    previous.task.content === next.task.content &&
    previous.task.status === next.task.status &&
    sameTaskRowColors(previous.colors, next.colors)
);

function areTasksEqual(previous: readonly TodoTask[], next: readonly TodoTask[]): boolean {
  if (previous === next) {
    return true;
  }
  if (previous.length !== next.length) {
    return false;
  }
  for (let index = 0; index < previous.length; index += 1) {
    const previousTask = previous[index];
    const nextTask = next[index];
    if (!previousTask || !nextTask) {
      return false;
    }
    if (previousTask.content !== nextTask.content || previousTask.status !== nextTask.status) {
      return false;
    }
  }
  return true;
}

function areTodoTaskRowsPropsEqual(
  previous: Readonly<TodoTaskRowsProps>,
  next: Readonly<TodoTaskRowsProps>
): boolean {
  return (
    (previous.truncated ?? false) === (next.truncated ?? false) &&
    areTasksEqual(previous.tasks, next.tasks)
  );
}

/**
 * One row per todo task for the todoread/todowrite sheets: per-status icon,
 * selectable text, and muted line-through styling for cancelled tasks. A
 * truncated model shows the standard marker once all rows are mounted.
 *
 * A live transcript publish rebuilds the todo model (a fresh `tasks` array with
 * the same contents), so the memo comparator skips the whole body when nothing
 * changed. Large lists mount `TODO_TASK_FIRST_PAINT_ROWS` rows on first paint
 * and add `TODO_TASK_MOUNT_BATCH_ROWS` per timer batch so opening a 500-task
 * list never mounts every native multiline text in one frame.
 */
function TodoTaskRowsImpl({ tasks, truncated = false }: Readonly<TodoTaskRowsProps>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const [mountedRows, setMountedRows] = useState(TODO_TASK_FIRST_PAINT_ROWS);

  const visibleTasks = useMemo(() => tasks.slice(0, mountedRows), [tasks, mountedRows]);
  const hasMoreRows = mountedRows < tasks.length;

  useEffect(() => {
    if (mountedRows >= tasks.length) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setMountedRows(current => nextTodoTaskMountCount(current, tasks.length));
    }, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [mountedRows, tasks.length]);

  return (
    <View>
      {visibleTasks.map((task, index) => (
        <TodoTaskRow key={index} task={task} colors={colors} />
      ))}
      {truncated && !hasMoreRows ? (
        <Text
          accessibilityLabel={t('common.contentTruncated')}
          className="mt-1 text-xs text-muted-foreground"
        >
          {t('common.truncated')}
        </Text>
      ) : null}
    </View>
  );
}

export const TodoTaskRows = memo(TodoTaskRowsImpl, areTodoTaskRowsPropsEqual);
