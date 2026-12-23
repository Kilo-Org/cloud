'use client';

import { adminFetch } from '@/lib/admin/admin-fetch';

import {
  AutoRoutingClassifierAnalyticsResponseSchema,
  AutoRoutingClassifierModelResponseSchema,
  type AutoRoutingAnalyticsPeriod,
  type AutoRoutingClassifierAnalyticsResponse,
  type AutoRoutingClassifierModelResponse,
  type UpdateClassifierModelRequest,
} from '@kilocode/auto-routing-contracts';
import React, { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { toast } from 'sonner';
import { BarChart3, Clock3, DollarSign, HelpCircle, RefreshCw, Route, Save } from 'lucide-react';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { useTRPC } from '@/lib/trpc/utils';
import { pinnedModelFor, RouterBenchmarksSection } from './BenchmarksSection';
import { adminRetryDelay, parseAdminResponse } from './admin-fetch';
import { RegionalClassifierCard } from './RegionalClassifierCard';
import { useSystemOneModelOptions } from './system-one-models';

const periods: Array<{ value: AutoRoutingAnalyticsPeriod; label: string }> = [
  { value: '1h', label: '1h' },
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
];

async function fetchClassifierModel() {
  const response = await adminFetch('/admin/api/auto-routing/classifier-model');
  return parseAdminResponse<AutoRoutingClassifierModelResponse>(
    response,
    AutoRoutingClassifierModelResponseSchema
  );
}

async function saveClassifierModel(update: UpdateClassifierModelRequest) {
  const response = await adminFetch('/admin/api/auto-routing/classifier-model', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(update),
  });
  return parseAdminResponse<AutoRoutingClassifierModelResponse>(
    response,
    AutoRoutingClassifierModelResponseSchema
  );
}

async function fetchClassifierAnalytics(period: AutoRoutingAnalyticsPeriod) {
  const searchParams = new URLSearchParams({ period });
  const response = await adminFetch(`/admin/api/auto-routing/classifier-analytics?${searchParams}`);
  return parseAdminResponse<AutoRoutingClassifierAnalyticsResponse>(
    response,
    AutoRoutingClassifierAnalyticsResponseSchema
  );
}

function formatNumber(value: number) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value);
}

function formatDecimal(value: number, maximumFractionDigits = 1) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits }).format(value);
}

function formatPercent(value: number) {
  return `${formatDecimal(value * 100, 1)}%`;
}

function formatCredits(value: number) {
  if (value > 0 && value < 0.0001) {
    return new Intl.NumberFormat('en-US', {
      maximumSignificantDigits: 3,
      notation: 'compact',
    }).format(value);
  }

  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: value > 0 && value < 1 ? 4 : 2,
    maximumFractionDigits: value > 0 && value < 1 ? 4 : 2,
  }).format(value);
}

// Cache hits are a subset of requests that produced a classification, so the
// hit rate uses classifiedRequests (not totalRequests) as the denominator.
export function summaryRates(
  summary: AutoRoutingClassifierAnalyticsResponse['summary'] | undefined
) {
  const totalRequests = summary?.totalRequests ?? 0;
  const classifiedRequests = summary?.classifiedRequests ?? 0;
  return {
    classifiedRate: totalRequests > 0 ? classifiedRequests / totalRequests : 0,
    cacheHitRate: classifiedRequests > 0 ? (summary?.cachedRequests ?? 0) / classifiedRequests : 0,
  };
}

function MetricHelp({ label, description }: { label: string; description: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Explain ${label}`}
          className="text-muted-foreground hover:text-foreground h-6 w-6"
        >
          <HelpCircle className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" align="end" className="max-w-80">
        {description}
      </TooltipContent>
    </Tooltip>
  );
}

function MetricCard({
  title,
  value,
  detail,
  icon: Icon,
  loading,
  help,
}: {
  title: string;
  value: string;
  detail?: string;
  icon: typeof BarChart3;
  loading?: boolean;
  help: string;
}) {
  return (
    <Card className="rounded-lg">
      <CardHeader className="flex flex-row items-center justify-between space-y-0 p-4 pb-2">
        <CardTitle className="text-muted-foreground text-sm font-medium">{title}</CardTitle>
        <div className="flex items-center gap-1">
          <Icon className="text-muted-foreground size-4" />
          <MetricHelp label={title} description={help} />
        </div>
      </CardHeader>
      <CardContent className="p-4 pt-0">
        {loading ? (
          <Skeleton className="h-8 w-24" />
        ) : (
          <div className="text-2xl font-semibold tabular-nums">{value}</div>
        )}
        {detail ? <p className="text-muted-foreground mt-1 text-xs">{detail}</p> : null}
      </CardContent>
    </Card>
  );
}

function BreakdownCard({
  title,
  help,
  loading,
  children,
}: {
  title: string;
  help: string;
  loading: boolean;
  children: ReactNode;
}) {
  return (
    <Card className="rounded-lg">
      <CardHeader className="flex flex-row items-center justify-between space-y-0 p-4 pb-2">
        <CardTitle className="text-base">{title}</CardTitle>
        <MetricHelp label={title} description={help} />
      </CardHeader>
      <CardContent className="p-4 pt-0">
        {loading ? <Skeleton className="h-40 w-full" /> : children}
      </CardContent>
    </Card>
  );
}

function EmptyTableRow({ colSpan }: { colSpan: number }) {
  return (
    <TableRow>
      <TableCell colSpan={colSpan} className="text-muted-foreground h-16 text-center">
        No data
      </TableCell>
    </TableRow>
  );
}

export function AutoRoutingBreakdownTables({
  analytics,
  loading,
}: {
  analytics?: AutoRoutingClassifierAnalyticsResponse;
  loading: boolean;
}) {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 xl:grid-cols-2">
        <BreakdownCard
          title="Status"
          help="Breakdown by raw classifier status, with classifier_error:<subtype> rows for classifier failures."
          loading={loading}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Requests</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {analytics?.statusBreakdown.length ? (
                analytics.statusBreakdown.map(row => (
                  <TableRow key={row.status}>
                    <TableCell>
                      <Badge variant="outline" className="max-w-56 truncate">
                        {row.status || 'unknown'}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNumber(row.requests)}
                    </TableCell>
                  </TableRow>
                ))
              ) : (
                <EmptyTableRow colSpan={2} />
              )}
            </TableBody>
          </Table>
        </BreakdownCard>

        <BreakdownCard
          title="Classifier Models"
          help="Classifier model used for each request, or unknown when no classifier call happened."
          loading={loading}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Requests</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {analytics?.classifierModelBreakdown.length ? (
                analytics.classifierModelBreakdown.map(row => (
                  <TableRow key={row.classifierModel}>
                    <TableCell className="max-w-64 truncate font-mono text-xs">
                      {row.classifierModel || 'unknown'}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNumber(row.requests)}
                    </TableCell>
                  </TableRow>
                ))
              ) : (
                <EmptyTableRow colSpan={2} />
              )}
            </TableBody>
          </Table>
        </BreakdownCard>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <BreakdownCard
          title="Task Types"
          help="Successful classifier task categories and their average classifier confidence."
          loading={loading}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Task</TableHead>
                <TableHead className="text-right">Requests</TableHead>
                <TableHead className="text-right">Confidence</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {analytics?.taskTypeBreakdown.length ? (
                analytics.taskTypeBreakdown.map(row => (
                  <TableRow key={row.taskType}>
                    <TableCell className="capitalize">
                      {row.taskType.replaceAll('_', ' ')}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNumber(row.requests)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatPercent(row.avgConfidence)}
                    </TableCell>
                  </TableRow>
                ))
              ) : (
                <EmptyTableRow colSpan={3} />
              )}
            </TableBody>
          </Table>
        </BreakdownCard>

        <BreakdownCard
          title="Task Subtypes"
          help="Successful classifier task and subtask pairs with their average classifier confidence."
          loading={loading}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Type</TableHead>
                <TableHead>Subtype</TableHead>
                <TableHead className="text-right">Requests</TableHead>
                <TableHead className="text-right">Confidence</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {analytics?.taskSubtypeBreakdown.length ? (
                analytics.taskSubtypeBreakdown.map(row => (
                  <TableRow key={`${row.taskType}:${row.subtaskType}`}>
                    <TableCell className="max-w-32 truncate capitalize">
                      {row.taskType.replaceAll('_', ' ')}
                    </TableCell>
                    <TableCell className="max-w-40 truncate capitalize">
                      {row.subtaskType.replaceAll('_', ' ')}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNumber(row.requests)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatPercent(row.avgConfidence)}
                    </TableCell>
                  </TableRow>
                ))
              ) : (
                <EmptyTableRow colSpan={4} />
              )}
            </TableBody>
          </Table>
        </BreakdownCard>
      </div>
    </div>
  );
}

function ClassifierTab({
  classifierModelQuery,
  systemOneModelsQuery,
  analyticsQuery,
  period,
  onPeriodChange,
}: {
  classifierModelQuery: UseQueryResult<AutoRoutingClassifierModelResponse, Error>;
  systemOneModelsQuery: UseQueryResult<ModelOption[], Error>;
  analyticsQuery: UseQueryResult<AutoRoutingClassifierAnalyticsResponse, Error>;
  period: AutoRoutingAnalyticsPeriod;
  onPeriodChange: (period: AutoRoutingAnalyticsPeriod) => void;
}) {
  const [selectedModel, setSelectedModel] = useState('');
  const queryClient = useQueryClient();

  useEffect(() => {
    const override = classifierModelQuery.data?.override;
    const model = classifierModelQuery.data?.model;
    if (model !== undefined) {
      setSelectedModel(override ?? model);
    }
  }, [classifierModelQuery.data?.override, classifierModelQuery.data?.model]);

  const saveMutation = useMutation({
    mutationFn: (model: string | null) => saveClassifierModel({ model }),
    onSuccess: (data, model) => {
      queryClient.setQueryData<AutoRoutingClassifierModelResponse>(
        ['auto-routing', 'classifier-model'],
        previous => ({ ...data, regional: previous?.regional ?? data.regional })
      );
      setSelectedModel(data.override ?? data.model);
      if (model === null) {
        toast.success(`Override cleared — ${data.model} in effect`);
      } else {
        toast.success('Classifier model override saved');
      }
    },
    onError: error => {
      toast.error(error instanceof Error ? error.message : 'Failed to update classifier model');
    },
  });

  const classifierModelError =
    classifierModelQuery.error instanceof Error ? classifierModelQuery.error.message : undefined;
  const systemOneModelsError =
    systemOneModelsQuery.error instanceof Error ? systemOneModelsQuery.error.message : undefined;
  const currentOverride = classifierModelQuery.data?.override ?? null;
  const hasClassifierModelLoaded = classifierModelQuery.isSuccess;
  const hasModelChange =
    hasClassifierModelLoaded &&
    selectedModel.trim().length > 0 &&
    selectedModel !== (currentOverride ?? '');
  const summary = analyticsQuery.data?.summary;
  const totalRequests = summary?.totalRequests ?? 0;
  const { classifiedRate, cacheHitRate } = summaryRates(summary);
  const analyticsErrorMessage =
    analyticsQuery.error instanceof Error
      ? analyticsQuery.error.message
      : 'Failed to load classifier analytics';
  const hasInitialAnalyticsError = analyticsQuery.isError && !analyticsQuery.data;

  return (
    <div className="flex flex-col gap-4">
      <Card className="rounded-lg">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 p-4 pb-2">
          <CardTitle className="text-base">Classifier model override</CardTitle>
          <MetricHelp
            label="Classifier model override"
            description="Classifier models are System One models. When unset, the latest classifier benchmark winner is used, or the default model when no winner is published. Setting an override bypasses the benchmark winner. Saving updates KV config without a redeploy."
          />
        </CardHeader>
        <CardContent className="flex flex-col gap-4 p-4 pt-0">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Effective model</dt>
            <dd className="font-mono text-xs truncate">
              {classifierModelQuery.data?.model ?? <Skeleton className="h-4 w-48" />}
            </dd>
            <dt className="text-muted-foreground">Override</dt>
            <dd className="font-mono text-xs truncate">
              {classifierModelQuery.isLoading ? (
                <Skeleton className="h-4 w-48" />
              ) : (
                (classifierModelQuery.data?.override ?? 'none')
              )}
            </dd>
            <dt className="text-muted-foreground">Benchmark winner</dt>
            <dd className="font-mono text-xs truncate">
              {classifierModelQuery.isLoading ? (
                <Skeleton className="h-4 w-48" />
              ) : (
                (classifierModelQuery.data?.benchmarkWinner ?? 'not yet published')
              )}
            </dd>
            <dt className="text-muted-foreground">Default model</dt>
            <dd className="font-mono text-xs truncate">
              {classifierModelQuery.data?.defaultModel ?? <Skeleton className="h-4 w-48" />}
            </dd>
          </dl>
          <div className="grid gap-4 lg:grid-cols-[1fr_auto_auto] lg:items-end">
            <ModelCombobox
              label="Set override"
              models={systemOneModelsQuery.data ?? []}
              value={selectedModel}
              onValueChange={setSelectedModel}
              pinnedModel={
                currentOverride &&
                !systemOneModelsQuery.data?.some(option => option.id === currentOverride)
                  ? pinnedModelFor(currentOverride)
                  : undefined
              }
              isLoading={systemOneModelsQuery.isLoading || classifierModelQuery.isLoading}
              error={classifierModelError ?? systemOneModelsError}
              placeholder={classifierModelQuery.data?.defaultModel ?? 'Select classifier model'}
              className="w-full"
            />
            <Button
              type="button"
              onClick={() => saveMutation.mutate(selectedModel)}
              disabled={!hasModelChange || saveMutation.isPending}
              className="w-full lg:w-auto"
            >
              <Save className="size-4" />
              Save override
            </Button>
            {currentOverride !== null ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => saveMutation.mutate(null)}
                disabled={saveMutation.isPending}
                className="w-full lg:w-auto text-destructive hover:text-destructive"
              >
                Clear override
              </Button>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {classifierModelQuery.data?.regional ? (
        <RegionalClassifierCard
          regional={classifierModelQuery.data.regional}
          models={systemOneModelsQuery.data ?? []}
          isLoading={systemOneModelsQuery.isLoading}
          error={classifierModelError ?? systemOneModelsError}
          save={async regionalModel => {
            const queryKey = ['auto-routing', 'classifier-model'];
            const data = await saveClassifierModel({ regionalModel });
            // A read that started before the save would restore the old value.
            await queryClient.cancelQueries({ queryKey });
            queryClient.setQueryData<AutoRoutingClassifierModelResponse>(queryKey, previous =>
              previous ? { ...previous, regional: data.regional } : data
            );
          }}
        />
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">Classifier Analytics</h2>
          <p className="text-muted-foreground text-sm">
            Costs are OpenRouter credits, or USD for regional calls on the Vercel AI Gateway.
          </p>
        </div>
        <div
          className="flex w-fit rounded-md border p-1"
          role="group"
          aria-label="Analytics period"
        >
          {periods.map(option => (
            <Button
              key={option.value}
              type="button"
              size="sm"
              variant={period === option.value ? 'secondary' : 'ghost'}
              aria-pressed={period === option.value}
              onClick={() => onPeriodChange(option.value)}
              className="h-8 px-3"
            >
              {option.label}
            </Button>
          ))}
        </div>
      </div>

      {analyticsQuery.error ? (
        <div className="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-sm">
          {analyticsErrorMessage}
        </div>
      ) : null}

      {hasInitialAnalyticsError ? (
        <Card className="rounded-lg">
          <CardContent className="text-muted-foreground p-4 text-sm">
            Classifier analytics could not be loaded. Refresh the page to try again.
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            <MetricCard
              title="Requests"
              value={formatNumber(totalRequests)}
              detail={`${formatPercent(classifiedRate)} classified`}
              icon={Route}
              loading={analyticsQuery.isLoading}
              help="Total auto-routing analytics rows in the selected period. Includes classified requests, classifier errors, and invalid input statuses."
            />
            <MetricCard
              title="Cache Hit Rate"
              value={formatPercent(cacheHitRate)}
              detail={`${formatNumber(summary?.cachedRequests ?? 0)} served from cache`}
              icon={BarChart3}
              loading={analyticsQuery.isLoading}
              help="Percent of classified requests served from the per-conversation decision cache instead of a classifier model call. Cached decisions cost no credits."
            />
            <MetricCard
              title="Classifier Latency"
              value={`${formatDecimal(summary?.avgDurationMs ?? 0)} ms`}
              detail={`p95 ${formatDecimal(summary?.p95DurationMs ?? 0)} ms`}
              icon={Clock3}
              loading={analyticsQuery.isLoading}
              help="Average classifier model call runtime for requests that reached classifier execution. Decisions served from the cache are excluded. The detail shows p95 latency."
            />
            <MetricCard
              title="Classifier Cost"
              value={formatCredits(summary?.totalCostCredits ?? 0)}
              detail="OpenRouter credits and Vercel USD"
              icon={DollarSign}
              loading={analyticsQuery.isLoading}
              help="Summed classifier cost: OpenRouter credits, plus the USD list price of regional calls on the Vercel AI Gateway."
            />
            <MetricCard
              title="Classifier Errors"
              value={formatNumber(summary?.classifierErrors ?? 0)}
              detail={`${formatNumber(summary?.invalidRequests ?? 0)} invalid inputs`}
              icon={BarChart3}
              loading={analyticsQuery.isLoading}
              help="Requests where classifier execution or classifier output failed. The detail counts mirror payloads the worker rejected (malformed JSON or schema mismatch), which usually indicates gateway/worker version skew during a deploy."
            />
          </div>

          <AutoRoutingBreakdownTables
            analytics={analyticsQuery.data}
            loading={analyticsQuery.isLoading}
          />
        </>
      )}
    </div>
  );
}

export function AutoRoutingAdminContent() {
  const [period, setPeriod] = useState<AutoRoutingAnalyticsPeriod>('24h');
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  const classifierModelQuery = useQuery({
    queryKey: ['auto-routing', 'classifier-model'],
    queryFn: fetchClassifierModel,
    retryDelay: adminRetryDelay,
  });
  const analyticsQuery = useQuery({
    queryKey: ['auto-routing', 'classifier-analytics', period],
    queryFn: () => fetchClassifierAnalytics(period),
    retryDelay: adminRetryDelay,
  });
  const systemOneModelsQuery = useSystemOneModelOptions();

  const isRefreshing =
    classifierModelQuery.isFetching || analyticsQuery.isFetching || systemOneModelsQuery.isFetching;

  return (
    <div className="flex w-full flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Auto Routing</h1>
          <p className="text-muted-foreground text-sm">
            Classifier telemetry plus per-router policy, benchmarks and routing tables.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            void classifierModelQuery.refetch();
            void analyticsQuery.refetch();
            void systemOneModelsQuery.refetch();
            // Invalidate the shared selector catalogs the benchmark pickers read:
            // the REST list (query key prefix ['openrouter-models']) and the tRPC
            // model selector list the app shell and the newer pickers use.
            void queryClient.invalidateQueries({ queryKey: ['openrouter-models'] });
            void queryClient.invalidateQueries({
              queryKey: ['auto-routing', 'benchmark-registry'],
            });
            void queryClient.invalidateQueries({
              queryKey: trpc.models.selectorList.queryKey(),
            });
          }}
          disabled={isRefreshing}
          className="w-fit"
        >
          <RefreshCw className={cn('size-4', isRefreshing && 'animate-spin')} />
          Refresh
        </Button>
      </div>

      <Tabs defaultValue="classifier">
        <TabsList>
          <TabsTrigger value="classifier">Classifier</TabsTrigger>
          <TabsTrigger value="efficient">Efficient</TabsTrigger>
          <TabsTrigger value="frontier">Frontier</TabsTrigger>
        </TabsList>

        <TabsContent value="classifier" forceMount className="mt-4 data-[state=inactive]:hidden">
          <ClassifierTab
            classifierModelQuery={classifierModelQuery}
            systemOneModelsQuery={systemOneModelsQuery}
            analyticsQuery={analyticsQuery}
            period={period}
            onPeriodChange={setPeriod}
          />
        </TabsContent>

        <TabsContent value="efficient" className="mt-4">
          <RouterBenchmarksSection key="efficient" router="efficient" />
        </TabsContent>

        <TabsContent value="frontier" className="mt-4">
          <RouterBenchmarksSection key="frontier" router="frontier" />
        </TabsContent>
      </Tabs>
    </div>
  );
}
