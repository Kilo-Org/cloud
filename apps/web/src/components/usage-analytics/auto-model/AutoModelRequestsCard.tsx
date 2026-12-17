'use client';

import { useState } from 'react';
import Link from 'next/link';
import { X } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  RequestLogDetailsSheet,
  userLabel,
  type RequestLogRow,
} from '@/components/organizations/request-logs/RequestLogDetailsSheet';
import { formatMicrodollarsAsUsd } from '@/components/organizations/request-logs/format';
import { humanize } from '../format';
import {
  colorForTask,
  subtaskLabel,
  taskLabel,
  type AutoModelCrossFilter,
  type AutoModelStrategy,
} from './auto-model-dashboard-data';

function formatTimeShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function buildRequestLogsHref(input: {
  readonly organizationId: string | null;
  readonly strategy: AutoModelStrategy;
  readonly filter: AutoModelCrossFilter | null;
}): string {
  const basePath = input.organizationId
    ? `/organizations/${input.organizationId}/request-logs`
    : '/request-logs';
  const params = new URLSearchParams();
  if (input.strategy === 'efficient') params.set('auto', 'kilo-auto/efficient');
  if (input.strategy === 'frontier') params.set('auto', 'kilo-auto/frontier');
  if (input.filter?.type === 'task' && input.filter.value !== 'unknown') {
    params.set('task', input.filter.value);
  } else if (input.filter?.type === 'subtask') {
    params.set('subtask', input.filter.value);
  } else if (input.filter?.type === 'model') {
    params.set('model', input.filter.value);
  }
  const query = params.toString();
  return query ? `${basePath}?${query}` : basePath;
}

export function AutoModelRequestsCard({
  loading,
  canReadRequestLogs,
  organizationId,
  isOrgWideView,
  strategy,
  rows,
  totalRequestCount,
  activeFilter,
  onClearFilter,
}: {
  readonly loading: boolean;
  readonly canReadRequestLogs: boolean;
  readonly organizationId: string | null;
  readonly isOrgWideView: boolean;
  readonly strategy: AutoModelStrategy;
  readonly rows: readonly RequestLogRow[];
  readonly totalRequestCount: number;
  readonly activeFilter: AutoModelCrossFilter | null;
  readonly onClearFilter: () => void;
}) {
  const [selectedRow, setSelectedRow] = useState<RequestLogRow | null>(null);
  const visibleRows = rows.slice(0, 8);
  const requestLogsHref = buildRequestLogsHref({
    organizationId,
    strategy,
    filter: activeFilter,
  });

  return (
    <>
      <Card className="flex flex-col gap-0" data-testid="auto-model-requests-card">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <CardTitle className="text-sm font-semibold">Requests</CardTitle>
            {activeFilter && (
              <span
                className="inline-flex h-6 items-center gap-1.5 rounded-md border border-[#ffdd00] px-2 text-xs"
                data-testid="auto-model-active-filter-chip"
              >
                <span>
                  {activeFilter.type === 'subtask'
                    ? `${activeFilter.parentTaskLabel} › ${activeFilter.label}`
                    : activeFilter.label}
                </span>
                <button
                  type="button"
                  aria-label="Clear filter"
                  onClick={onClearFilter}
                  className="text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center"
                >
                  <X className="size-3" />
                </button>
              </span>
            )}
          </div>
          {canReadRequestLogs && (
            <Link
              href={requestLogsHref}
              className="text-muted-foreground hover:text-foreground text-xs transition-colors"
            >
              {totalRequestCount > 0
                ? `Open all ${totalRequestCount.toLocaleString()} in Request logs →`
                : 'Open Request logs →'}
            </Link>
          )}
        </CardHeader>

        <CardContent className="flex-1 overflow-x-auto">
          {!canReadRequestLogs ? (
            <p className="text-muted-foreground py-8 text-center text-xs">
              Organization request logs require an Owner, Admin, or Billing Manager role.
            </p>
          ) : loading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          ) : visibleRows.length === 0 ? (
            <p className="text-muted-foreground py-8 text-center text-xs">
              {activeFilter
                ? 'No recent Auto Model requests match this filter in the latest log window.'
                : 'No recent Auto Model requests in the latest 1-hour request log window.'}
            </p>
          ) : (
            <Table className="w-full text-[13px]">
              <TableHeader>
                <TableRow className="border-border h-auto hover:bg-transparent">
                  <TableHead className="text-muted-foreground h-auto w-14 px-0 pb-2 text-xs font-normal">
                    Time
                  </TableHead>
                  {isOrgWideView && (
                    <TableHead className="text-muted-foreground h-auto px-2 pb-2 text-xs font-normal">
                      Person
                    </TableHead>
                  )}
                  <TableHead className="text-muted-foreground h-auto px-2 pb-2 text-xs font-normal">
                    Agent
                  </TableHead>
                  <TableHead className="text-muted-foreground h-auto px-2 pb-2 text-xs font-normal">
                    Task
                  </TableHead>
                  <TableHead className="text-muted-foreground h-auto px-2 pb-2 text-xs font-normal">
                    Model
                  </TableHead>
                  <TableHead className="text-muted-foreground h-auto px-0 pb-2 text-right text-xs font-normal">
                    Cost
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleRows.map(row => {
                  const agentName = row.mode
                    ? humanize(row.mode)
                    : row.feature
                      ? humanize(row.feature)
                      : '—';
                  const hasTask = Boolean(row.task_type);
                  return (
                    <TableRow
                      key={row.id}
                      tabIndex={0}
                      onClick={() => setSelectedRow(row)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setSelectedRow(row);
                        }
                      }}
                      className="border-border/50 hover:bg-accent/35 cursor-pointer"
                    >
                      <TableCell className="text-muted-foreground px-0 py-2.5 font-mono text-xs tabular-nums">
                        {formatTimeShort(row.created_at)}
                      </TableCell>
                      {isOrgWideView && (
                        <TableCell className="max-w-36 truncate px-2 py-2.5">
                          {userLabel(row.user)}
                        </TableCell>
                      )}
                      <TableCell className="text-muted-foreground px-2 py-2.5 whitespace-nowrap">
                        {agentName}
                      </TableCell>
                      <TableCell className="max-w-56 truncate px-2 py-2.5">
                        {hasTask ? (
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className="inline-block size-2 shrink-0 rounded-[2px]"
                              style={{ backgroundColor: colorForTask(row.task_type) }}
                              aria-hidden="true"
                            />
                            <span className="text-foreground/90">{taskLabel(row.task_type)}</span>
                            {row.subtask_type && (
                              <span className="text-muted-foreground truncate">
                                · {subtaskLabel(row.subtask_type)}
                              </span>
                            )}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">Unclassified</span>
                        )}
                      </TableCell>
                      <TableCell className="max-w-44 truncate px-2 py-2.5 font-mono text-xs">
                        {row.served_model || row.model || '—'}
                      </TableCell>
                      <TableCell className="px-0 py-2.5 text-right font-mono text-xs tabular-nums">
                        {formatMicrodollarsAsUsd(row.cost_microdollars)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <RequestLogDetailsSheet
        organizationId={organizationId}
        row={selectedRow}
        onOpenChange={open => {
          if (!open) setSelectedRow(null);
        }}
      />
    </>
  );
}
