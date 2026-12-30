'use client';

import { Fragment, useEffect, useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight, Loader2, RefreshCw } from 'lucide-react';
import AdminPage from '@/app/admin/components/AdminPage';
import {
  useCloudAgentNextHealthErrorSessions,
  useCloudAgentNextHealthSummary,
  useCloudAgentNextHealthTopErrors,
  type CloudAgentNextHealthFilters,
  type CloudAgentFailureResponsibilityFilter,
} from '@/app/admin/api/cloud-agent-next/hooks';
import { CopyButton } from '@/components/shared/CopyButton';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { rollingHealthInterval } from './health-interval';
import {
  DEFAULT_FAILURE_RESPONSIBILITY_FILTER,
  failureReasonLabel,
  getObservedHealthStats,
  type ObservedHealthOutcomeKind,
} from './health-summary';
import {
  DEFAULT_HEALTH_PERIOD,
  HEALTH_PERIOD_OPTIONS,
  getHealthPeriodOption,
  getStoredHealthPeriod,
  isHealthPeriod,
  setStoredHealthPeriod,
  type HealthPeriod,
} from './health-period-preference';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

const DEFAULT_RANGE: HealthPeriod = DEFAULT_HEALTH_PERIOD;

const utcLongLabel = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function intervalForRange(range: HealthPeriod): CloudAgentNextHealthFilters {
  return rollingHealthInterval(getHealthPeriodOption(range));
}

const outcomePresentation = {
  completed: {
    label: 'Completed runs',
    segment: 'bg-green-500',
    marker: 'border-green-500',
    value: 'text-green-400',
  },
  interrupted: {
    label: 'Interrupted runs',
    segment: 'bg-muted-foreground',
    marker: 'border-muted-foreground',
    value: 'text-foreground',
  },
  user: {
    label: 'User failures',
    segment: 'bg-yellow-500',
    marker: 'border-yellow-500',
    value: 'text-yellow-400',
  },
  platform: {
    label: 'Platform failures',
    segment: 'bg-red-500',
    marker: 'border-red-500',
    value: 'text-red-400',
  },
  provider: {
    label: 'Provider failures',
    segment: 'bg-orange-500',
    marker: 'border-orange-500',
    value: 'text-orange-400',
  },
  unknown: {
    label: 'Unknown failures',
    segment: 'bg-gray-500',
    marker: 'border-gray-500',
    value: 'text-foreground',
  },
} satisfies Record<
  ObservedHealthOutcomeKind,
  { label: string; segment: string; marker: string; value: string }
>;

function DashboardSkeleton() {
  return (
    <div className="flex flex-col gap-6" role="status" aria-label="Loading Cloud Agent health">
      <Skeleton className="h-32 w-full" />
      <Skeleton className="h-72 w-full" />
    </div>
  );
}

function HealthSummary({ summary }: { summary: HealthSummaryData }) {
  const stats = getObservedHealthStats(summary);
  const distributionLabel = stats.outcomes
    .map(outcome => `${outcomePresentation[outcome.kind].label}: ${outcome.count}`)
    .join(', ');
  return (
    <Card>
      <CardHeader>
        <CardTitle>Observed health</CardTitle>
        <CardDescription>
          Completed and interrupted runs alongside platform, provider, user, and unknown failures.
          Every percentage is a share of all observed outcomes.
        </CardDescription>
        <p className="text-muted-foreground pt-2 text-sm tabular-nums">
          <span className="text-foreground font-semibold">
            {stats.observedOutcomes.toLocaleString()} observed outcomes
          </span>{' '}
          · {stats.observedRuns.toLocaleString()} runs + {stats.setupFailures.toLocaleString()}{' '}
          setup failures
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div
          className="bg-muted flex h-3 overflow-hidden rounded-full"
          role="group"
          aria-label={`Observed outcome distribution. ${distributionLabel}`}
        >
          {stats.outcomes
            .filter(outcome => outcome.count > 0)
            .map(outcome => {
              const presentation = outcomePresentation[outcome.kind];
              const share = outcome.sharePercent ?? 0;
              return (
                <Tooltip key={outcome.kind}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={cn(
                        'h-full cursor-help focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-white',
                        presentation.segment
                      )}
                      style={{ width: `${share}%` }}
                      aria-label={`${presentation.label}: ${outcome.count.toLocaleString()}, ${share.toFixed(1)}% of outcomes`}
                    />
                  </TooltipTrigger>
                  <TooltipContent>
                    <p className="font-medium">{presentation.label}</p>
                    <p className="text-muted-foreground tabular-nums">
                      {outcome.count.toLocaleString()} · {share.toFixed(1)}% of outcomes
                    </p>
                  </TooltipContent>
                </Tooltip>
              );
            })}
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
          {stats.outcomes.map(outcome => {
            const presentation = outcomePresentation[outcome.kind];
            return (
              <div
                key={outcome.kind}
                className={cn('min-w-0 border-l-2 pl-3', presentation.marker)}
              >
                <div className="text-muted-foreground min-h-8 text-xs">{presentation.label}</div>
                <div className={cn('mt-1 text-xl font-semibold tabular-nums', presentation.value)}>
                  {outcome.count.toLocaleString()}
                </div>
                <div className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                  {outcome.sharePercent === null
                    ? '--'
                    : `${outcome.sharePercent.toFixed(1)}% of outcomes`}
                </div>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

function errorSourceBadge(source: TopError['source']) {
  return <Badge variant="secondary">{source === 'setup' ? 'Setup' : 'Run'}</Badge>;
}

const RESPONSIBILITY_LABELS = {
  platform: 'Platform',
  provider: 'Provider',
  user: 'User',
  unknown: 'Unknown',
} as const;

function responsibilityBadge(responsibility: TopError['responsibility']) {
  return (
    <Badge
      variant={responsibility === 'platform' ? 'destructive' : 'secondary'}
      className={
        responsibility === 'user'
          ? 'border-yellow-500/30 bg-yellow-500/10 text-yellow-700 dark:text-yellow-300'
          : responsibility === 'provider'
            ? 'border-orange-500/30 bg-orange-500/10 text-orange-700 dark:text-orange-300'
            : responsibility === 'unknown'
              ? 'text-muted-foreground'
              : undefined
      }
    >
      {RESPONSIBILITY_LABELS[responsibility]}
    </Badge>
  );
}

function ErrorSessionsDialog({
  error,
  interval,
  trigger,
  onClose,
}: {
  error: TopError;
  interval: CloudAgentNextHealthFilters;
  trigger: HTMLButtonElement;
  onClose: () => void;
}) {
  const sessions = useCloudAgentNextHealthErrorSessions(interval, error);
  const [diagnosticCheckTime, setDiagnosticCheckTime] = useState(Date.now);
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(() => new Set());
  const now = Date.now();
  const rows = (sessions.data?.rows ?? []).map(row => {
    const retained = row.diagnosticExpiresAt && new Date(row.diagnosticExpiresAt).getTime() > now;
    return {
      ...row,
      diagnostic: retained ? row.diagnostic : null,
    };
  });
  const nextDiagnosticExpiry = rows.reduce((next, row) => {
    const expiry = row.diagnosticExpiresAt ? new Date(row.diagnosticExpiresAt).getTime() : 0;
    return row.diagnostic && expiry > diagnosticCheckTime ? Math.min(next, expiry) : next;
  }, Infinity);

  function toggleSession(cloudAgentSessionId: string) {
    setExpandedSessions(previous => {
      const next = new Set(previous);
      if (next.has(cloudAgentSessionId)) next.delete(cloudAgentSessionId);
      else next.add(cloudAgentSessionId);
      return next;
    });
  }

  useEffect(() => {
    if (!Number.isFinite(nextDiagnosticExpiry)) return;
    const timeout = window.setTimeout(
      () => setDiagnosticCheckTime(Date.now()),
      Math.min(nextDiagnosticExpiry - Date.now(), 2_147_483_647)
    );
    return () => window.clearTimeout(timeout);
  }, [nextDiagnosticExpiry, diagnosticCheckTime]);

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent
        className="grid max-h-[calc(100vh-3rem)] w-[calc(100vw-2rem)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-5xl"
        onCloseAutoFocus={event => {
          if (trigger.isConnected) {
            event.preventDefault();
            trigger.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Affected sessions</DialogTitle>
          <DialogDescription>
            {RESPONSIBILITY_LABELS[error.responsibility]} · {failureReasonLabel(error.reason)} ·{' '}
            <span className="font-mono text-xs">
              {error.source} / {error.stage} / {error.code}
            </span>{' '}
            — {error.count.toLocaleString()} matching error events in the selected period.
          </DialogDescription>
        </DialogHeader>
        {sessions.isLoading ? (
          <div
            className="text-muted-foreground flex items-center justify-center gap-2 py-10 text-sm"
            role="status"
          >
            <Loader2 className="size-4 animate-spin" /> Loading affected sessions...
          </div>
        ) : sessions.error ? (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertTitle>Could not load affected sessions</AlertTitle>
            <AlertDescription>{sessions.error.message}</AlertDescription>
          </Alert>
        ) : rows.length === 0 ? (
          <p className="text-muted-foreground py-8 text-sm">
            No retained sessions found for this error.
          </p>
        ) : (
          <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
              <p className="text-muted-foreground tabular-nums">
                Showing {rows.length.toLocaleString()} of{' '}
                {sessions.data?.totalSessions.toLocaleString()} affected sessions
                {sessions.data && sessions.data.totalSessions > sessions.data.limit
                  ? ' (newest first)'
                  : ''}
                .
              </p>
              <CopyButton
                text={rows.map(row => row.kiloSessionId).join('\n')}
                label="visible Kilo session IDs"
                showText
              />
            </div>
            <p className="text-muted-foreground text-xs">
              Message and wrapper IDs, diagnostics, and last seen refer to the latest matching event
              per session. Diagnostics expire after 30 days; stored text is redacted and may be
              generic. No message history is loaded.
            </p>
            <div className="min-h-0 overflow-auto rounded-lg border">
              <Table>
                <TableCaption className="sr-only">
                  Sessions affected by the selected Cloud Agent error and their latest matching
                  event.
                </TableCaption>
                <TableHeader className="bg-card sticky top-0 z-10">
                  <TableRow>
                    <TableHead className="w-10 px-1">
                      <span className="sr-only">Details</span>
                    </TableHead>
                    <TableHead>Kilo session ID</TableHead>
                    <TableHead>Cloud Agent ID</TableHead>
                    <TableHead>Last seen (UTC)</TableHead>
                    <TableHead className="text-right">Events</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map(row => {
                    const expanded = expandedSessions.has(row.cloudAgentSessionId);
                    const detailId = `health-error-session-details-${row.cloudAgentSessionId}`;
                    return (
                      <Fragment key={row.cloudAgentSessionId}>
                        <TableRow className={expanded ? 'border-b-0' : undefined}>
                          <TableCell className="w-10 px-1 py-0">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-expanded={expanded}
                              aria-controls={detailId}
                              aria-label={`${expanded ? 'Hide' : 'Show'} details for ${row.kiloSessionId}`}
                              onClick={() => toggleSession(row.cloudAgentSessionId)}
                            >
                              {expanded ? (
                                <ChevronDown className="size-4" />
                              ) : (
                                <ChevronRight className="size-4" />
                              )}
                            </Button>
                          </TableCell>
                          <TableCell className="font-mono text-xs">
                            <span className="flex items-center gap-1">
                              {row.kiloSessionId}
                              <CopyButton text={row.kiloSessionId} label="Kilo session ID" />
                            </span>
                          </TableCell>
                          <TableCell className="font-mono text-xs">
                            <span className="flex items-center gap-1">
                              {row.cloudAgentSessionId}
                              <CopyButton text={row.cloudAgentSessionId} label="Cloud Agent ID" />
                            </span>
                          </TableCell>
                          <TableCell className="text-muted-foreground font-mono text-xs whitespace-nowrap">
                            {row.lastSeen ? (
                              <time dateTime={row.lastSeen} title={row.lastSeen}>
                                {utcLongLabel.format(new Date(row.lastSeen))} UTC
                              </time>
                            ) : (
                              '--'
                            )}
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums">
                            {row.matchingEvents.toLocaleString()}
                          </TableCell>
                        </TableRow>
                        {expanded && (
                          <TableRow>
                            <TableCell className="py-0" />
                            <TableCell id={detailId} colSpan={4} className="pt-0">
                              <dl className="grid gap-3 text-xs sm:grid-cols-3">
                                {[
                                  { label: 'Sandbox ID', value: row.sandboxId },
                                  {
                                    label:
                                      error.source === 'setup'
                                        ? 'Initial message ID'
                                        : 'Message ID',
                                    value: row.messageId,
                                  },
                                  { label: 'Wrapper run ID', value: row.wrapperRunId },
                                ].map(({ label, value }) => (
                                  <div key={label} className="min-w-0">
                                    <dt className="text-muted-foreground">{label}</dt>
                                    <dd className="flex items-center gap-1 font-mono">
                                      <span className="break-all">{value ?? 'Not recorded'}</span>
                                      {value && (
                                        <CopyButton
                                          text={value}
                                          label={label}
                                          className="shrink-0"
                                        />
                                      )}
                                    </dd>
                                  </div>
                                ))}
                                <div className="sm:col-span-3">
                                  <dt className="text-muted-foreground">Stored diagnostic</dt>
                                  <dd className="mt-1 wrap-anywhere whitespace-pre-wrap">
                                    {row.diagnostic || 'Not available (missing or expired)'}
                                  </dd>
                                </div>
                              </dl>
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function TopErrors({
  errors,
  totals,
  interval,
  responsibility,
  summary,
  onResponsibilityChange,
}: {
  errors: TopError[];
  totals: TopErrorsData['errorTotals'];
  interval: CloudAgentNextHealthFilters;
  responsibility: CloudAgentFailureResponsibilityFilter;
  summary: HealthSummaryData;
  onResponsibilityChange: (value: CloudAgentFailureResponsibilityFilter) => void;
}) {
  const [selectedError, setSelectedError] = useState<{
    error: TopError;
    trigger: HTMLButtonElement;
  } | null>(null);
  const total = errors.reduce((count, error) => count + error.count, 0);
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <CardTitle>Top errors</CardTitle>
            <CardDescription className="mt-1">
              Setup failures and failed runs only. Showing {errors.length.toLocaleString()} of{' '}
              {totals.groups.toLocaleString()} groups, covering {total.toLocaleString()} of{' '}
              {totals.events.toLocaleString()} events for the selected responsibility.
              {totals.groups > errors.length &&
                ` ${(totals.groups - errors.length).toLocaleString()} groups not shown (top 10 limit).`}{' '}
              Select an error to inspect sessions.
            </CardDescription>
          </div>
          <div className="flex min-w-52 flex-col gap-2">
            <Label htmlFor="cloud-agent-failure-responsibility">Responsibility</Label>
            <Select
              value={responsibility}
              onValueChange={value =>
                onResponsibilityChange(value as CloudAgentFailureResponsibilityFilter)
              }
            >
              <SelectTrigger id="cloud-agent-failure-responsibility">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="platform">
                  Platform ({summary.platformFailures.toLocaleString()})
                </SelectItem>
                <SelectItem value="provider">
                  Provider ({summary.providerFailures.toLocaleString()})
                </SelectItem>
                <SelectItem value="user">User ({summary.userFailures.toLocaleString()})</SelectItem>
                <SelectItem value="unknown">
                  Unknown ({summary.unknownFailures.toLocaleString()})
                </SelectItem>
                <SelectItem value="all">
                  All failures ({(summary.failedRuns + summary.setupFailures).toLocaleString()})
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <p className="text-muted-foreground text-xs">
          Sessions and known sandboxes are distinct within each group, not additive across groups.
          Known sandboxes exclude sessions without a recorded sandbox ID; zero known does not mean
          zero impact.
        </p>
      </CardHeader>
      <CardContent>
        {errors.length === 0 ? (
          <p className="text-muted-foreground py-8 text-sm">
            No operational errors observed in this period.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableCaption className="sr-only">
                Top operational Cloud Agent errors in the selected period. Select an error to
                inspect affected sessions.
              </TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Responsibility</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead className="text-right">Events</TableHead>
                  <TableHead className="text-right">Affected sessions</TableHead>
                  <TableHead className="text-right">Known sandboxes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {errors.map(error => {
                  const diagnosticId = `health-top-error-diagnostic-${error.source}-${error.stage}-${error.code}-${error.responsibility}-${error.reason}`;
                  return (
                    <TableRow
                      key={`${error.responsibility}:${error.reason}:${error.source}:${error.stage}:${error.code}`}
                    >
                      <TableCell>{responsibilityBadge(error.responsibility)}</TableCell>
                      <TableCell className="p-1">
                        <Button
                          variant="ghost"
                          className="h-auto w-full justify-start px-2 py-2 text-left"
                          aria-label={`View affected sessions for ${RESPONSIBILITY_LABELS[error.responsibility]} ${failureReasonLabel(error.reason)}, ${error.count.toLocaleString()} events`}
                          aria-describedby={diagnosticId}
                          onClick={event =>
                            setSelectedError({ error, trigger: event.currentTarget })
                          }
                        >
                          <span className="flex min-w-0 flex-col gap-0.5">
                            <span className="text-sm">{failureReasonLabel(error.reason)}</span>
                            <span
                              id={diagnosticId}
                              className="text-muted-foreground max-w-xs truncate text-xs"
                              title={
                                error.latestDiagnostic
                                  ? `${error.stage} / ${error.code} / ${error.latestDiagnostic}`
                                  : `${error.stage} / ${error.code}`
                              }
                            >
                              <span className="font-mono">
                                {error.stage} / {error.code}
                              </span>
                              {error.latestDiagnostic ? ` / ${error.latestDiagnostic}` : ''}
                            </span>
                          </span>
                        </Button>
                      </TableCell>
                      <TableCell>{errorSourceBadge(error.source)}</TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {error.count.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {error.affectedSessions.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        <span className="font-mono">{error.knownSandboxes.toLocaleString()}</span>
                        {error.sessionsWithoutSandbox > 0 && (
                          <p className="text-muted-foreground text-xs">
                            {error.sessionsWithoutSandbox.toLocaleString()}{' '}
                            {error.sessionsWithoutSandbox === 1 ? 'session' : 'sessions'} without ID
                          </p>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        {selectedError && (
          <ErrorSessionsDialog
            error={selectedError.error}
            interval={interval}
            trigger={selectedError.trigger}
            onClose={() => setSelectedError(null)}
          />
        )}
      </CardContent>
    </Card>
  );
}

type HealthSummaryData = NonNullable<ReturnType<typeof useCloudAgentNextHealthSummary>['data']>;
type TopErrorsData = NonNullable<ReturnType<typeof useCloudAgentNextHealthTopErrors>['data']>;
type TopError = TopErrorsData['topErrors'][number];

export function TopErrorsSection({
  isLoading,
  data,
  error,
  interval,
  responsibility,
  summary,
  onResponsibilityChange,
}: {
  isLoading: boolean;
  data: TopErrorsData | undefined;
  error: { message: string } | null;
  interval: CloudAgentNextHealthFilters;
  responsibility: CloudAgentFailureResponsibilityFilter;
  summary: HealthSummaryData;
  onResponsibilityChange: (value: CloudAgentFailureResponsibilityFilter) => void;
}) {
  if (isLoading) {
    return (
      <div role="status" aria-label="Loading Cloud Agent top errors">
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }
  if (data) {
    return (
      <TopErrors
        errors={data.topErrors}
        totals={data.errorTotals}
        interval={interval}
        responsibility={responsibility}
        summary={summary}
        onResponsibilityChange={onResponsibilityChange}
      />
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Top errors</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-muted-foreground py-8 text-sm">
          {error
            ? 'Could not load Cloud Agent top errors. Use Refresh to try again.'
            : 'No Cloud Agent top errors data available for this period.'}
        </p>
      </CardContent>
    </Card>
  );
}

export default function CloudAgentNextOutcomesPage() {
  const [range, setRange] = useState<HealthPeriod>(DEFAULT_RANGE);
  const [interval, setInterval] = useState(() => intervalForRange(DEFAULT_RANGE));
  const [responsibility, setResponsibility] = useState<CloudAgentFailureResponsibilityFilter>(
    DEFAULT_FAILURE_RESPONSIBILITY_FILTER
  );
  const [hasLoadedPeriodPreference, setHasLoadedPeriodPreference] = useState(false);
  const summaryHealth = useCloudAgentNextHealthSummary(interval, hasLoadedPeriodPreference);
  const topErrorsHealth = useCloudAgentNextHealthTopErrors(
    interval,
    hasLoadedPeriodPreference,
    responsibility
  );
  const error = summaryHealth.error ?? topErrorsHealth.error;
  const isFetching = summaryHealth.isFetching || topErrorsHealth.isFetching;

  useEffect(() => {
    const storedRange = getStoredHealthPeriod();
    if (storedRange !== DEFAULT_RANGE) {
      setRange(storedRange);
      setInterval(intervalForRange(storedRange));
    }
    setHasLoadedPeriodPreference(true);
  }, []);

  function updateRange(value: string) {
    if (!isHealthPeriod(value)) return;
    setStoredHealthPeriod(value);
    setRange(value);
    setInterval(intervalForRange(value));
  }

  function refresh() {
    const nextInterval = intervalForRange(range);
    if (
      nextInterval.startDate === interval.startDate &&
      nextInterval.endDate === interval.endDate
    ) {
      void Promise.all([summaryHealth.refetch(), topErrorsHealth.refetch()]);
      return;
    }
    setInterval(nextInterval);
  }

  return (
    <AdminPage
      breadcrumbs={
        <BreadcrumbItem>
          <BreadcrumbPage>Cloud Agent health</BreadcrumbPage>
        </BreadcrumbItem>
      }
      buttons={
        <Button variant="outline" size="sm" onClick={refresh} disabled={isFetching}>
          <RefreshCw className={isFetching ? 'animate-spin' : ''} /> Refresh
        </Button>
      }
    >
      <div className="flex w-full flex-col gap-6">
        <div className="flex flex-col justify-between gap-4 md:flex-row md:items-end">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Cloud Agent health</h1>
            <p className="text-muted-foreground mt-1 max-w-2xl text-sm">
              Operational outcomes from best-effort Cloud Agent reporting.
            </p>
          </div>
          <div className="flex flex-col gap-2 md:w-72">
            <Label htmlFor="cloud-agent-health-period">Period</Label>
            <Select value={range} onValueChange={updateRange}>
              <SelectTrigger id="cloud-agent-health-period" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {HEALTH_PERIOD_OPTIONS.map(option => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <p className="text-muted-foreground text-xs">
          Reporting is best-effort, so totals can undercount execution. Periods end at refresh time.
        </p>
        {error && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertTitle>Could not load Cloud Agent health</AlertTitle>
            <AlertDescription>{error.message}</AlertDescription>
          </Alert>
        )}
        {isFetching && !summaryHealth.isLoading && (
          <div className="text-muted-foreground flex items-center gap-2 text-sm" role="status">
            <Loader2 className="size-4 animate-spin" /> Refreshing health data...
          </div>
        )}
        {!hasLoadedPeriodPreference || summaryHealth.isLoading ? (
          <DashboardSkeleton />
        ) : summaryHealth.data ? (
          <>
            <HealthSummary summary={summaryHealth.data} />
            <TopErrorsSection
              isLoading={topErrorsHealth.isLoading}
              data={topErrorsHealth.data}
              error={topErrorsHealth.error}
              interval={interval}
              responsibility={responsibility}
              summary={summaryHealth.data}
              onResponsibilityChange={setResponsibility}
            />
          </>
        ) : null}
      </div>
    </AdminPage>
  );
}
