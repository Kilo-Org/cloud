'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { adminFetch } from '@/lib/admin/admin-fetch';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import type { MissingBackfillCounts, MissingBackfillJob } from '@/lib/backfills/counts';

type BackfillRowProps = {
  job:
    | 'normalized-email'
    | 'email-domain'
    | 'block-blacklisted-domains'
    | 'blocked-at'
    | 'blocked-user-pepper'
    | 'safety-identifiers';
  title: string;
  children: React.ReactNode;
};

type Counts = { missing: number } | { unblocked: number };
type CountsResponse = Counts | MissingBackfillCounts;
type BatchLog = { processed: number; timestamp: Date };

const MISSING_COUNTS_ENDPOINT = '/admin/api/backfills/counts';
const MISSING_COUNTS_QUERY_KEY = ['backfill-counts'] as const;

export function BackfillRow({ job, title, children }: BackfillRowProps) {
  const [logs, setLogs] = useState<BatchLog[]>([]);
  const queryClient = useQueryClient();
  const blocksUsers = job === 'block-blacklisted-domains';
  const endpoint =
    job === 'safety-identifiers' ? '/admin/api/safety-identifiers' : `/admin/api/backfills/${job}`;
  const queryKey = blocksUsers ? [`${job}-counts`] : MISSING_COUNTS_QUERY_KEY;
  const {
    data: counts,
    isLoading,
    error,
  } = useQuery<CountsResponse, Error, Counts>({
    queryKey,
    queryFn: async (): Promise<CountsResponse> => {
      const res = await adminFetch(blocksUsers ? endpoint : MISSING_COUNTS_ENDPOINT);
      if (!res.ok) {
        throw new Error(`Could not load backfill status (HTTP ${res.status})`);
      }
      return res.json();
    },
    select: (data): Counts => {
      if (blocksUsers) return data as Counts;
      return { missing: (data as MissingBackfillCounts)[job as MissingBackfillJob] };
    },
    refetchInterval: false,
  });

  const mutation = useMutation({
    mutationFn: async (): Promise<BackfillBatchResult> => {
      const res = await adminFetch(endpoint, { method: 'POST' });
      if (!res.ok) {
        const body = (await res.json()) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      return res.json();
    },
    onSuccess: ({ processed }) => {
      setLogs(prev => [{ processed, timestamp: new Date() }, ...prev]);
      return queryClient.invalidateQueries({ queryKey });
    },
  });

  const remaining = counts && ('unblocked' in counts ? counts.unblocked : counts.missing);
  const doneLabel = blocksUsers
    ? 'All blocked'
    : job === 'blocked-user-pepper'
      ? 'All rotated'
      : 'All filled';
  const action = blocksUsers ? 'Block users' : 'Run batch';

  return (
    <section aria-labelledby={job} className="space-y-2 px-4 py-3">
      <div className="flex flex-col gap-2 @2xl:flex-row @2xl:items-center @2xl:gap-6">
        <div className="min-w-0 flex-1">
          <h2 id={job} className="text-sm font-semibold">
            {title}
          </h2>
          <p className="text-muted-foreground text-sm">{children}</p>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 @2xl:gap-4">
          <div role="status" className="tabular-nums">
            {isLoading ? (
              <Badge variant="secondary">Loading…</Badge>
            ) : remaining === undefined ? (
              <Badge variant="destructive">Status unavailable</Badge>
            ) : remaining === 0 ? (
              <Badge
                variant="outline"
                className="text-status-success border-status-success-border bg-status-success-surface"
              >
                {doneLabel}
              </Badge>
            ) : (
              <Badge variant="warning">
                {remaining.toLocaleString()} {blocksUsers ? 'unblocked' : 'missing'}
              </Badge>
            )}
          </div>
          <Button
            size="sm"
            variant="outline"
            className="w-28 pointer-coarse:h-11"
            onClick={() => mutation.mutate()}
            disabled={!remaining || mutation.isPending}
          >
            {mutation.isPending ? 'Running…' : action}
            <span className="sr-only">: {title}</span>
          </Button>
        </div>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}
      {mutation.isError && (
        <Alert variant="destructive">
          <AlertDescription>{mutation.error.message}</AlertDescription>
        </Alert>
      )}
      {logs.length > 0 && (
        <ul
          aria-label="Batch log"
          className="text-muted-foreground max-h-24 overflow-y-auto font-mono text-xs"
        >
          {logs.map(log => (
            <li key={log.timestamp.getTime()} className="flex gap-2">
              <span className="shrink-0">{log.timestamp.toLocaleTimeString()}</span>
              <span>
                {blocksUsers ? 'blocked' : 'processed'} {log.processed.toLocaleString()} users
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
