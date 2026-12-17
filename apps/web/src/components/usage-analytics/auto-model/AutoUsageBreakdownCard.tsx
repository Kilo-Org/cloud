'use client';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type {
  AutoModelCrossFilter,
  AutoUsageGroup,
  SimpleUsageBarRow,
  StackedTaskUsageRow,
} from './auto-model-dashboard-data';

export function AutoUsageBreakdownCard({
  loading,
  group,
  onGroupChange,
  agents,
  tasks,
  models,
  activeFilter,
  onSelectFilter,
}: {
  readonly loading: boolean;
  readonly group: AutoUsageGroup;
  readonly onGroupChange: (group: AutoUsageGroup) => void;
  readonly agents: readonly SimpleUsageBarRow[];
  readonly tasks: readonly StackedTaskUsageRow[];
  readonly models: readonly SimpleUsageBarRow[];
  readonly activeFilter: AutoModelCrossFilter | null;
  readonly onSelectFilter: (filter: AutoModelCrossFilter | null) => void;
}) {
  const toggleFilter = (next: AutoModelCrossFilter) => {
    if (activeFilter?.type === next.type && activeFilter.value === next.value) {
      onSelectFilter(null);
      return;
    }
    onSelectFilter(next);
  };

  const simpleRows = group === 'agents' ? agents : models;
  const hasSimpleFilter =
    activeFilter !== null &&
    ((group === 'agents' && activeFilter.type === 'agent') ||
      (group === 'models' && activeFilter.type === 'model'));

  return (
    <Card className="flex flex-col gap-0" data-testid="auto-model-usage-breakdown">
      <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
        <CardTitle className="text-sm font-semibold">Usage</CardTitle>
        <Tabs value={group} onValueChange={next => onGroupChange(next as AutoUsageGroup)}>
          <TabsList className="h-7 p-0.5" aria-label="Group usage by">
            <TabsTrigger value="agents" className="h-6 px-2.5 text-xs">
              Agents
            </TabsTrigger>
            <TabsTrigger value="tasks" className="h-6 px-2.5 text-xs">
              Tasks
            </TabsTrigger>
            <TabsTrigger value="models" className="h-6 px-2.5 text-xs">
              Models
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-2">
        {loading ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-7 w-full" />
            <Skeleton className="h-7 w-full" />
            <Skeleton className="h-7 w-full" />
            <Skeleton className="h-7 w-full" />
          </div>
        ) : group === 'tasks' ? (
          tasks.length === 0 ? (
            <p className="text-muted-foreground py-8 text-center text-xs">
              No Auto Model task usage in this period.
            </p>
          ) : (
            <div className="flex flex-col gap-2.5">
              {tasks.map(task => {
                const taskSelected =
                  activeFilter?.type === 'task' && activeFilter.value === task.taskId;
                return (
                  <div key={task.taskId} className="flex flex-col gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        toggleFilter({
                          type: 'task',
                          value: task.taskId,
                          label: task.label,
                        })
                      }
                      className={cn(
                        'flex w-full cursor-pointer items-center justify-between text-left text-[13px] transition-colors',
                        taskSelected
                          ? 'text-foreground font-semibold'
                          : task.isUnknown
                            ? 'text-muted-foreground hover:text-foreground'
                            : 'text-foreground/90 hover:text-foreground'
                      )}
                    >
                      <span className="truncate">{task.label}</span>
                      <span className="text-muted-foreground font-mono text-xs tabular-nums">
                        {task.shareOfTotalPct}%
                      </span>
                    </button>

                    <div className="bg-muted/40 flex h-1.5 w-full gap-px overflow-hidden rounded-full">
                      {task.subtasks.length > 0 ? (
                        task.subtasks.map(sub => {
                          const subSelected =
                            activeFilter?.type === 'subtask' &&
                            activeFilter.value === sub.subtaskId;
                          return (
                            <Tooltip key={sub.subtaskId}>
                              <TooltipTrigger asChild>
                                <button
                                  type="button"
                                  aria-label={`Filter requests to ${sub.label}`}
                                  onClick={() =>
                                    toggleFilter({
                                      type: 'subtask',
                                      value: sub.subtaskId,
                                      label: sub.label,
                                      parentTask: task.taskId,
                                      parentTaskLabel: task.label,
                                    })
                                  }
                                  style={{
                                    width: `${Math.max(1, sub.shareOfTotalPct)}%`,
                                    backgroundColor: sub.colorWithAlpha,
                                  }}
                                  className={cn(
                                    'h-full cursor-pointer transition-opacity hover:opacity-100',
                                    subSelected && 'ring-foreground ring-1 ring-inset'
                                  )}
                                />
                              </TooltipTrigger>
                              <TooltipContent side="top" className="text-xs">
                                {sub.label} · {sub.shareOfTaskPct}% of {task.label.toLowerCase()}
                              </TooltipContent>
                            </Tooltip>
                          );
                        })
                      ) : (
                        <span
                          style={{
                            width: `${Math.max(1, task.shareOfTotalPct)}%`,
                            backgroundColor: task.isUnknown ? '#52525b' : task.color,
                          }}
                          className="block h-full"
                        />
                      )}
                    </div>

                    {task.subtasks.length > 0 && (
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                        {task.subtasks.map(sub => {
                          const subSelected =
                            activeFilter?.type === 'subtask' &&
                            activeFilter.value === sub.subtaskId;
                          return (
                            <button
                              key={sub.subtaskId}
                              type="button"
                              onClick={() =>
                                toggleFilter({
                                  type: 'subtask',
                                  value: sub.subtaskId,
                                  label: sub.label,
                                  parentTask: task.taskId,
                                  parentTaskLabel: task.label,
                                })
                              }
                              className={cn(
                                'inline-flex cursor-pointer items-center gap-1.5 transition-colors',
                                subSelected
                                  ? 'text-foreground font-medium'
                                  : 'text-muted-foreground hover:text-foreground'
                              )}
                            >
                              <span
                                className="inline-block size-2 rounded-[2px]"
                                style={{ backgroundColor: sub.colorWithAlpha }}
                                aria-hidden="true"
                              />
                              <span>{sub.label}</span>
                              <span className="font-mono tabular-nums">{sub.shareOfTaskPct}%</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : simpleRows.length === 0 ? (
          <p className="text-muted-foreground py-8 text-center text-xs">
            No Auto Model {group} usage in this period.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {simpleRows.map(row => {
              const filterType = group === 'agents' ? 'agent' : 'model';
              const isSelected =
                activeFilter?.type === filterType && activeFilter.value === row.key;
              return (
                <button
                  key={row.key}
                  type="button"
                  onClick={() =>
                    toggleFilter({
                      type: filterType,
                      value: row.key,
                      label: row.label,
                    })
                  }
                  className={cn(
                    'flex w-full cursor-pointer flex-col gap-1.5 rounded py-1 text-left transition-opacity',
                    hasSimpleFilter && !isSelected && 'opacity-40 hover:opacity-80'
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[13px]">
                    <span
                      className={cn(
                        'truncate',
                        group === 'models' && 'font-mono text-xs',
                        isSelected
                          ? 'text-foreground font-semibold'
                          : row.dimmed
                            ? 'text-muted-foreground'
                            : 'text-foreground/90'
                      )}
                    >
                      {row.label}
                    </span>
                    <span className="text-muted-foreground font-mono text-xs tabular-nums">
                      {row.percentage}%
                    </span>
                  </div>
                  <div className="bg-muted/40 h-1 w-full overflow-hidden rounded-full">
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${Math.max(1, row.percentage)}%`,
                        backgroundColor: row.color,
                      }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
