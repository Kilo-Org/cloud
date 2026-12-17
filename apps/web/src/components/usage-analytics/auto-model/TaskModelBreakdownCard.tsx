'use client';

import { Fragment, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { AutoModelCrossFilter, TaskPerformanceRow } from './auto-model-dashboard-data';

function formatAvgCost(usd: number): string {
  if (usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

export function TaskModelBreakdownCard({
  loading,
  rows,
  activeFilter,
  onSelectFilter,
}: {
  readonly loading: boolean;
  readonly rows: readonly TaskPerformanceRow[];
  readonly activeFilter: AutoModelCrossFilter | null;
  readonly onSelectFilter: (filter: AutoModelCrossFilter | null) => void;
}) {
  const [expandedTasks, setExpandedTasks] = useState<Readonly<Record<string, boolean>>>({});

  const minAccuracyPct = rows[0]?.minAccuracyPct ?? 80;
  const maxCostUsd = Math.max(
    ...rows.flatMap(r => [
      r.avgCostUsd,
      r.baselineAvgCostUsd ?? 0,
      ...r.subtasks.flatMap(s => [s.avgCostUsd, s.baselineAvgCostUsd ?? 0]),
    ]),
    0.01
  );

  const toggleExpand = (taskId: string) => {
    setExpandedTasks(prev => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  const toggleFilter = (next: AutoModelCrossFilter) => {
    if (activeFilter?.type === next.type && activeFilter.value === next.value) {
      onSelectFilter(null);
      return;
    }
    onSelectFilter(next);
  };

  return (
    <Card className="flex flex-col gap-0" data-testid="auto-model-task-breakdown">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
        <CardTitle className="text-sm font-semibold">Model picked per task</CardTitle>
        <div className="text-muted-foreground flex flex-wrap items-center gap-3.5 text-[11px]">
          <span className="inline-flex items-center gap-1.5">
            <span
              className="inline-block h-1.5 w-3 rounded-xs bg-gradient-to-r from-[#3b82f6] via-[#ec4899] to-[#14b8a6]"
              aria-hidden="true"
            />
            Accuracy
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-3 w-0.5 rounded-xs bg-zinc-500" aria-hidden="true" />
            Bar {minAccuracyPct}%
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-1.5 w-3 rounded-xs bg-[#ffdd00]" aria-hidden="true" />
            Auto Model cost
          </span>
        </div>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col">
        {loading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : rows.length === 0 ? (
          <div className="border-border bg-surface-inset/50 text-muted-foreground flex min-h-44 flex-col items-center justify-center rounded-lg border p-6 text-center text-xs">
            <p className="text-foreground font-medium">No classified task routing rows yet</p>
            <p className="mt-1 max-w-sm">
              Task-level model selections and benchmark accuracy appear once verified Auto Model
              routing hours exist for this period.
            </p>
          </div>
        ) : (
          <div className="flex flex-col">
            <div className="text-muted-foreground grid grid-cols-[minmax(140px,1.25fr)_1fr_1fr] items-center gap-3 pb-2 text-[11px]">
              <span className="pl-5">Task</span>
              <span>
                Accuracy <span className="text-muted-foreground/70">┆ bar {minAccuracyPct}%</span>
              </span>
              <span>Avg. cost / req</span>
            </div>

            {rows.map(task => {
              const isOpen = Boolean(expandedTasks[task.taskId]);
              const isSelected =
                activeFilter?.type === 'task' && activeFilter.value === task.taskId;
              const costDenominator = Math.max(
                task.baselineAvgCostUsd ?? maxCostUsd,
                task.avgCostUsd,
                0.0001
              );
              const costPct = Math.max(3, Math.min(100, (task.avgCostUsd / costDenominator) * 100));

              return (
                <Fragment key={task.taskId}>
                  <div
                    className={cn(
                      'border-border/50 grid grid-cols-[minmax(140px,1.25fr)_1fr_1fr] items-center gap-3 border-t py-2 transition-colors',
                      isSelected ? 'bg-[#ffdd00]/10' : 'hover:bg-accent/30'
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-1">
                      {task.subtasks.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => toggleExpand(task.taskId)}
                          aria-label={`${isOpen ? 'Hide' : 'Show'} ${task.label} subtasks`}
                          aria-expanded={isOpen}
                          data-action={`toggle-task-${task.taskId}`}
                          className="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded"
                        >
                          <ChevronRight
                            className={cn(
                              'size-3.5 transition-transform duration-150',
                              isOpen && 'rotate-90'
                            )}
                          />
                        </button>
                      ) : (
                        <span className="size-5 shrink-0" />
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          toggleFilter({
                            type: 'task',
                            value: task.taskId,
                            label: task.label,
                          })
                        }
                        className="flex min-w-0 flex-1 cursor-pointer flex-col text-left"
                        title={`Filter requests to ${task.label} · Top pick: ${task.topModel}`}
                      >
                        <span className="text-foreground flex items-center gap-1.5 truncate text-[13px] font-medium">
                          <span
                            className="inline-block size-2 shrink-0 rounded-[2px]"
                            style={{ backgroundColor: task.color }}
                            aria-hidden="true"
                          />
                          <span className="truncate">{task.label}</span>
                        </span>
                        <span className="text-muted-foreground truncate font-mono text-[11px]">
                          {task.topModel}
                        </span>
                      </button>
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="bg-muted/50 relative h-1.5 flex-1 rounded-full">
                        {task.accuracyPct !== null && (
                          <div
                            className="absolute inset-y-0 left-0 rounded-full"
                            style={{
                              width: `${Math.min(100, task.accuracyPct)}%`,
                              backgroundColor: task.color,
                            }}
                          />
                        )}
                        <span
                          style={{ left: `${minAccuracyPct}%` }}
                          className="border-foreground/40 absolute -top-0.5 -bottom-0.5 border-l border-dashed"
                          aria-hidden="true"
                        />
                      </div>
                      <span className="text-muted-foreground w-9 text-right font-mono text-xs tabular-nums">
                        {task.accuracyPct !== null ? `${task.accuracyPct}%` : '—'}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="relative h-1.5 flex-1 rounded-full bg-zinc-700/70">
                        <div
                          className="absolute inset-y-0 left-0 rounded-full bg-[#ffdd00]"
                          style={{ width: `${costPct}%` }}
                        />
                      </div>
                      <span className="text-muted-foreground w-12 text-right font-mono text-xs tabular-nums">
                        {formatAvgCost(task.avgCostUsd)}
                      </span>
                    </div>
                  </div>

                  {isOpen &&
                    task.subtasks.map(sub => {
                      const subSelected =
                        activeFilter?.type === 'subtask' && activeFilter.value === sub.subtaskId;
                      const subDenom = Math.max(
                        sub.baselineAvgCostUsd ?? maxCostUsd,
                        sub.avgCostUsd,
                        0.0001
                      );
                      const subCostPct = Math.max(
                        3,
                        Math.min(100, (sub.avgCostUsd / subDenom) * 100)
                      );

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
                            'border-border/40 bg-surface-inset/40 grid w-full cursor-pointer grid-cols-[minmax(140px,1.25fr)_1fr_1fr] items-center gap-3 border-t py-1.5 text-left transition-colors',
                            subSelected ? 'bg-[#ffdd00]/10' : 'hover:bg-accent/30'
                          )}
                          title={`Filter requests to ${sub.label} · Top pick: ${sub.topModel}`}
                        >
                          <div className="flex min-w-0 flex-col pl-6">
                            <span className="text-muted-foreground truncate text-xs">
                              {sub.label}
                            </span>
                            <span className="text-muted-foreground/80 truncate font-mono text-[10.5px]">
                              {sub.topModel}
                            </span>
                          </div>

                          <div className="flex items-center gap-2">
                            <div className="bg-muted/50 relative h-1.5 flex-1 rounded-full">
                              {sub.accuracyPct !== null && (
                                <div
                                  className="absolute inset-y-0 left-0 rounded-full opacity-75"
                                  style={{
                                    width: `${Math.min(100, sub.accuracyPct)}%`,
                                    backgroundColor: task.color,
                                  }}
                                />
                              )}
                              <span
                                style={{ left: `${minAccuracyPct}%` }}
                                className="border-foreground/40 absolute -top-0.5 -bottom-0.5 border-l border-dashed"
                                aria-hidden="true"
                              />
                            </div>
                            <span className="text-muted-foreground w-9 text-right font-mono text-xs tabular-nums">
                              {sub.accuracyPct !== null ? `${sub.accuracyPct}%` : '—'}
                            </span>
                          </div>

                          <div className="flex items-center gap-2">
                            <div className="relative h-1.5 flex-1 rounded-full bg-zinc-700/70">
                              <div
                                className="absolute inset-y-0 left-0 rounded-full bg-[#ffdd00]/85"
                                style={{ width: `${subCostPct}%` }}
                              />
                            </div>
                            <span className="text-muted-foreground w-12 text-right font-mono text-xs tabular-nums">
                              {formatAvgCost(sub.avgCostUsd)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                </Fragment>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
