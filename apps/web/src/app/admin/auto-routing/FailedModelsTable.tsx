'use client';

import {
  RefreshBenchmarkProfilesResponseSchema,
  type AutoRouter,
  type BenchmarkPair,
  type BenchmarkProfileFailure,
  type BenchmarkRegistryFailedEntry,
  type BenchmarkRegistryResponse,
  type RefreshBenchmarkProfilesResponse,
} from '@kilocode/auto-routing-contracts';
import React from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { parseAdminResponse } from './admin-fetch';
import { AdminTimeLabel } from './AdminTimeLabel';
import { formatAdminTime } from './admin-time';

const QUEUE_LABELS: Record<BenchmarkRegistryFailedEntry['queues'][number], string> = {
  platform: 'Platform',
  user: 'User',
};

function failedEntryKey(entry: BenchmarkPair): string {
  return JSON.stringify([entry.model, entry.variant]);
}

function nextRetryText(failure: BenchmarkRegistryFailedEntry['failure'], now: Date): string {
  if (failure.kind === 'permanent') return 'Re-admit only';
  return Date.parse(failure.retryAfter) <= now.getTime()
    ? 'Eligible now'
    : formatAdminTime(failure.retryAfter, now.getTime()).local;
}

/**
 * Failed platform-queue pairs a bulk requeue can move now: retryable and still wanted by
 * the platform queue. The count is over every entry, never the console's search filter,
 * and includes pairs still inside their retry window because the bulk requeue ignores it.
 * A reply from a worker that predates `failedEntries` falls back to its aggregate, which
 * counts permanent failures too.
 */
export function countRetryablePlatformFailedEntries(data: BenchmarkRegistryResponse): number {
  if (data.failedEntries !== undefined) {
    return data.failedEntries.filter(
      entry => entry.queues.includes('platform') && entry.failure.kind === 'retryable'
    ).length;
  }
  return data.platform.failed;
}

/**
 * Why the worker made a pair permanent. The cause is part of the diagnosis, so the
 * console states it verbatim and explains what it means for the operator.
 */
export function failureCauseText(failure: BenchmarkProfileFailure): string | null {
  if (failure.kind !== 'permanent') return null;
  if (failure.cause === 'infrastructure_budget_exhausted') {
    return 'infrastructure_budget_exhausted — repeated proven failures with no new valid result since the last progress';
  }
  if (failure.cause === 'model_budget_exhausted') {
    return 'model_budget_exhausted — repeated failures attributed to the model itself';
  }
  return 'terminal_class — the failure class cannot succeed on retry';
}

function FailureReason({ failure }: { failure: BenchmarkProfileFailure }) {
  const reason = failure.reason ?? 'No reason recorded';
  const cause = failureCauseText(failure);
  return (
    <div className="min-w-48 max-w-96 text-xs">
      <p className="break-words whitespace-pre-wrap" title={reason}>
        {reason}
      </p>
      {cause ? <p className="text-muted-foreground mt-1 break-words">{cause}</p> : null}
    </div>
  );
}

function FailureTimes({ failure, now }: { failure: BenchmarkProfileFailure; now: Date }) {
  return (
    <div className="text-xs">
      <div>
        <span className="text-muted-foreground">First </span>
        <AdminTimeLabel iso={failure.firstFailedAt} now={now.getTime()} />
      </div>
      <div className="mt-1">
        <span className="text-muted-foreground">Last </span>
        <AdminTimeLabel iso={failure.lastFailedAt} now={now.getTime()} />
        <span className="text-muted-foreground">
          {' '}
          · {failure.attempts} {failure.attempts === 1 ? 'attempt' : 'attempts'}
        </span>
      </div>
    </div>
  );
}

/**
 * Failed registry pairs of the live identity across both queues. The console's **Requeue
 * failed models** moves every retryable platform pair now, ignoring its retry window;
 * permanent ones only through their own Re-admit, which also clears the attempt history
 * behind the diagnosis.
 */
export function FailedModelsTable({
  entries,
  now,
  readmittingKey,
  onReadmit,
}: {
  entries: readonly BenchmarkRegistryFailedEntry[];
  now: Date;
  readmittingKey: string | null;
  onReadmit: (entry: BenchmarkPair) => void;
}) {
  if (entries.length === 0) {
    return <p className="text-muted-foreground text-sm">No failed models</p>;
  }
  return (
    <>
      {/* Wide layouts keep the operator's table; narrow ones stack the same fields. */}
      <div className="hidden overflow-x-auto rounded-md border md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Model</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Failed</TableHead>
              <TableHead>Next retry</TableHead>
              <TableHead>
                <span className="sr-only">Action</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.map(entry => {
              const key = failedEntryKey(entry);
              const { failure } = entry;
              return (
                <TableRow key={key}>
                  <TableCell className="max-w-64">
                    <div className="font-mono text-xs break-all">{entry.model}</div>
                    <div className="text-muted-foreground text-xs">
                      <span className="font-mono">{entry.variant ?? 'default'}</span> ·{' '}
                      {entry.queues.map(queue => QUEUE_LABELS[queue]).join(', ')}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={failure.kind === 'permanent' ? 'destructive' : 'secondary'}>
                      {failure.kind === 'permanent' ? 'Permanent' : 'Retryable'}
                    </Badge>
                    <div className="text-muted-foreground mt-1 font-mono text-xs">
                      {failure.failureClass}
                    </div>
                  </TableCell>
                  <TableCell>
                    <FailureReason failure={failure} />
                  </TableCell>
                  <TableCell>
                    <FailureTimes failure={failure} now={now} />
                  </TableCell>
                  <TableCell className="text-xs">{nextRetryText(failure, now)}</TableCell>
                  <TableCell className="text-right">
                    <ReadmitButton
                      entry={entry}
                      readmitting={readmittingKey === key}
                      disabled={readmittingKey !== null}
                      onReadmit={onReadmit}
                    />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <ul className="flex flex-col gap-2 md:hidden">
        {entries.map(entry => {
          const key = failedEntryKey(entry);
          const { failure } = entry;
          return (
            <li key={key} className="rounded-md border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs break-all">{entry.model}</span>
                <Badge variant={failure.kind === 'permanent' ? 'destructive' : 'secondary'}>
                  {failure.kind === 'permanent' ? 'Permanent' : 'Retryable'}
                </Badge>
              </div>
              <p className="text-muted-foreground mt-1 text-xs">
                <span className="font-mono">{entry.variant ?? 'default'}</span> ·{' '}
                {entry.queues.map(queue => QUEUE_LABELS[queue]).join(', ')} ·{' '}
                <span className="font-mono">{failure.failureClass}</span>
              </p>
              <div className="mt-2">
                <FailureReason failure={failure} />
              </div>
              <div className="mt-2">
                <FailureTimes failure={failure} now={now} />
              </div>
              <p className="mt-2 text-xs">
                <span className="text-muted-foreground">Next retry </span>
                {nextRetryText(failure, now)}
              </p>
              <div className="mt-2">
                <ReadmitButton
                  entry={entry}
                  readmitting={readmittingKey === key}
                  disabled={readmittingKey !== null}
                  onReadmit={onReadmit}
                  className="min-h-11"
                />
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function ReadmitButton({
  entry,
  readmitting,
  disabled,
  onReadmit,
  className,
}: {
  entry: BenchmarkRegistryFailedEntry;
  readmitting: boolean;
  disabled: boolean;
  onReadmit: (entry: BenchmarkPair) => void;
  className?: string;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={className}
      disabled={disabled}
      aria-label={`Re-admit ${entry.model} ${entry.variant ?? 'default'}`}
      onClick={() => onReadmit({ model: entry.model, variant: entry.variant })}
    >
      <RotateCcw className="size-4" />
      {readmitting ? 'Re-admitting' : 'Re-admit'}
    </Button>
  );
}

/** The toast for a re-admit response, naming the drain's reason when the pair was refused. */
export function readmitOutcome(
  data: RefreshBenchmarkProfilesResponse,
  entry: BenchmarkPair
): { kind: 'success' | 'error'; message: string } {
  const label = `${entry.model} (${entry.variant ?? 'default'})`;
  if (data.refreshed.length > 0) return { kind: 'success', message: `${label} re-admitted` };
  if (data.unavailable.length > 0) {
    const refusal = data.refusals?.find(
      refused => refused.entry.model === entry.model && refused.entry.variant === entry.variant
    );
    return {
      kind: 'error',
      message: `${label} stays failed: ${refusal?.reason ?? 'the benchmark cannot run this pair.'}`,
    };
  }
  return {
    kind: 'error',
    message: `${label} was not re-admitted: it is no longer failed or is running`,
  };
}

async function readmitFailedModel(entry: BenchmarkPair, router: AutoRouter) {
  const response = await adminFetch('/admin/api/auto-routing/benchmark-registry/readmit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ router, entry }),
  });
  return parseAdminResponse(response, RefreshBenchmarkProfilesResponseSchema);
}

export function FailedModels({
  router,
  entries,
}: {
  router: AutoRouter;
  entries: readonly BenchmarkRegistryFailedEntry[];
}) {
  const queryClient = useQueryClient();
  const readmitMutation = useMutation({
    mutationFn: (entry: BenchmarkPair) => readmitFailedModel(entry, router),
    onSuccess: (data, entry) => {
      const outcome = readmitOutcome(data, entry);
      if (outcome.kind === 'success') toast.success(outcome.message);
      else toast.error(outcome.message);
      void queryClient.invalidateQueries({
        queryKey: ['auto-routing', 'benchmark-registry', router],
      });
    },
    onError: (error: unknown) => {
      toast.error(error instanceof Error ? error.message : 'Failed to re-admit the model');
    },
  });
  return (
    <FailedModelsTable
      entries={entries}
      now={new Date()}
      readmittingKey={
        readmitMutation.isPending && readmitMutation.variables
          ? failedEntryKey(readmitMutation.variables)
          : null
      }
      onReadmit={entry => readmitMutation.mutate(entry)}
    />
  );
}
