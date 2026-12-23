'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useTRPC } from '@/lib/trpc/utils';
import {
  BATCH_ROW_OPTIONS,
  INTERVAL_MS_OPTIONS,
  maxBackfillBatches,
  type BackfillPacing,
} from '@/lib/usage-backfill-pacing';
import { cn } from '@/lib/utils';

const count = new Intl.NumberFormat('en-US');
const timestamp = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const states = {
  unconfigured: {
    label: 'Not started',
    variant: 'secondary',
    help: 'Enable the backfill to copy historical usage into the v2 ledger.',
  },
  unsettled: {
    label: 'Waiting',
    variant: 'secondary',
    help: 'Copying starts one hour after the exclusive cutoff to allow late records to arrive.',
  },
  running: {
    label: 'Enabled',
    variant: 'new',
    help: 'The backfill waits for replication and vacuum to catch up, then resumes automatically. Turn it off to stop after the current batch.',
  },
  paused: {
    label: 'Paused',
    variant: 'warning',
    help: 'Enable the backfill to resume from the saved position once safety checks pass.',
  },
  complete: {
    label: 'Complete',
    variant: 'new',
    help: 'The copy reached the cutoff. Verify the results before switching reads.',
  },
} as const;

function dateLabel(value: string | null) {
  return value ? <time dateTime={value}>{timestamp.format(new Date(value))} UTC</time> : '—';
}

export function UsageBackfillContent() {
  const trpc = useTRPC();
  const client = useQueryClient();
  const [draft, setDraft] = useState<{
    expected: BackfillPacing;
    expectedEnabled: boolean;
    pacing: BackfillPacing;
  } | null>(null);
  const status = useQuery({
    ...trpc.admin.usageBackfill.get.queryOptions(),
    refetchInterval: 15_000,
  });
  const invalidateStatus = () =>
    client.invalidateQueries({ queryKey: trpc.admin.usageBackfill.get.queryKey() });
  const toggle = useMutation(
    trpc.admin.usageBackfill.setEnabled.mutationOptions({
      onSettled: invalidateStatus,
      onError: () =>
        toast.error('Could not change the backfill. Check the latest status and try again.'),
    })
  );
  const savePacing = useMutation(
    trpc.admin.usageBackfill.setPacing.mutationOptions({
      onSettled: async (_, error) => {
        await invalidateStatus();
        if (!error || error.data?.code === 'CONFLICT') setDraft(null);
      },
      onSuccess: () => toast.success('Backfill pacing saved.'),
      onError: error =>
        toast.error(
          error.data?.code === 'CONFLICT'
            ? 'The backfill changed. Review the latest settings and try again.'
            : 'Could not save backfill pacing. Try again.'
        ),
    })
  );

  const data = status.data;
  const pending = toggle.isPending || savePacing.isPending;
  const disabled = pending || status.isError;
  const refresh = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={status.isFetching || pending}
      onClick={() => void status.refetch()}
    >
      <RefreshCw className={cn('size-3.5', status.isFetching && 'motion-safe:animate-spin')} />
      Refresh
    </Button>
  );
  if (!data) {
    return status.isError ? (
      <div role="alert" className="flex items-center gap-3 text-sm">
        Could not load backfill status. {refresh}
      </div>
    ) : (
      <p role="status" className="text-muted-foreground text-sm">
        Loading backfill status…
      </p>
    );
  }

  const state = states[data.state];
  const current = { batchRows: data.batchRows, intervalMs: data.intervalMs };
  const enabled = data.enabled;
  const pacing = draft?.pacing ?? current;
  const maxRows = maxBackfillBatches(pacing.intervalMs) * pacing.batchRows;

  function editPacing(next: BackfillPacing) {
    // Polling must not replace the values the operator started editing.
    setDraft(
      next.batchRows === current.batchRows && next.intervalMs === current.intervalMs
        ? null
        : {
            expected: draft?.expected ?? current,
            expectedEnabled: draft?.expectedEnabled ?? enabled,
            pacing: next,
          }
    );
  }

  return (
    <Card className="max-w-5xl" aria-labelledby="backfill-title">
      <CardHeader className="gap-3 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <CardTitle id="backfill-title">Usage backfill</CardTitle>
            <Badge variant={state.variant} role="status">
              {state.label}
            </Badge>
          </div>
          <label className="flex min-h-11 items-center gap-3 text-sm font-medium">
            Enable backfill
            <Switch
              checked={data.enabled}
              disabled={disabled || data.state === 'complete'}
              aria-describedby="backfill-help"
              aria-busy={toggle.isPending}
              onCheckedChange={checked =>
                toggle.mutate({
                  enabled: checked,
                  expectedState: data.state,
                  expectedPacing: current,
                })
              }
            />
          </label>
        </div>
        <CardDescription id="backfill-help">{state.help}</CardDescription>
        {status.isError && (
          <p role="alert" className="text-status-warning text-sm">
            Showing the last known status. Refresh before changing the backfill.
          </p>
        )}
      </CardHeader>
      <CardContent className="space-y-6 p-4 pt-0 sm:p-6 sm:pt-0">
        <dl className="grid gap-x-4 gap-y-5 border-y py-5 sm:grid-cols-3">
          {[
            ['Rows scanned', count.format(data.scanned)],
            ['Rows inserted', count.format(data.inserted)],
            ['Already present', count.format(data.scanned - data.inserted)],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className="text-muted-foreground text-sm">{label}</dt>
              <dd className="mt-1 text-lg font-semibold tabular-nums sm:text-2xl">{value}</dd>
            </div>
          ))}
        </dl>
        <dl className="grid gap-4 text-sm tabular-nums lg:grid-cols-3">
          <div>
            <dt className="text-muted-foreground mb-1">Copy cursor</dt>
            <dd>{dateLabel(data.cursorAt)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground mb-1">Exclusive cutoff</dt>
            <dd>{dateLabel(data.endAt)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground mb-1">Last batch started</dt>
            <dd>{dateLabel(data.lastStartedAt)}</dd>
          </div>
        </dl>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
          <p className="text-muted-foreground text-sm tabular-nums">
            Current pace: Up to {data.maxBatches} batches/min · {count.format(data.batchRows)} rows
            per batch · {data.intervalMs / 1000}s between starts
          </p>
          {refresh}
        </div>
        {data.state !== 'unconfigured' && data.state !== 'complete' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end gap-4">
              <div className="grid grow gap-2 sm:grow-0">
                <Label htmlFor="backfill-rows">Rows per batch</Label>
                <Select
                  disabled={disabled}
                  value={String(pacing.batchRows)}
                  onValueChange={value => {
                    const batchRows = BATCH_ROW_OPTIONS.find(rows => String(rows) === value);
                    if (batchRows) editPacing({ ...pacing, batchRows });
                  }}
                >
                  <SelectTrigger
                    id="backfill-rows"
                    className="w-full tabular-nums pointer-coarse:min-h-11"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {BATCH_ROW_OPTIONS.map(rows => (
                      <SelectItem key={rows} value={String(rows)}>
                        {count.format(rows)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grow gap-2 sm:grow-0">
                <Label htmlFor="backfill-interval">Between starts</Label>
                <Select
                  disabled={disabled}
                  value={String(pacing.intervalMs)}
                  onValueChange={value => {
                    const intervalMs = INTERVAL_MS_OPTIONS.find(ms => String(ms) === value);
                    if (intervalMs) editPacing({ ...pacing, intervalMs });
                  }}
                >
                  <SelectTrigger
                    id="backfill-interval"
                    className="w-full tabular-nums pointer-coarse:min-h-11"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {INTERVAL_MS_OPTIONS.map(ms => (
                      <SelectItem key={ms} value={String(ms)}>
                        {ms / 1000}s
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <p aria-live="polite" className="py-2 text-sm tabular-nums">
                Up to {count.format(maxRows)} rows/min
              </p>
              <Button
                type="button"
                className="w-full sm:ml-auto sm:w-auto pointer-coarse:min-h-11"
                aria-describedby="backfill-pacing-help"
                aria-busy={savePacing.isPending}
                disabled={disabled || !draft}
                onClick={() => draft && savePacing.mutate(draft)}
              >
                {savePacing.isPending ? 'Saving…' : 'Save pacing'}
              </Button>
            </div>
            <p id="backfill-pacing-help" className="text-muted-foreground text-sm">
              Changes apply on the next cron run. Saving does not enable or pause the backfill.
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
