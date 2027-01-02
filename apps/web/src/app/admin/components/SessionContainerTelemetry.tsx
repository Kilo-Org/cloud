'use client';

import React, { memo, useMemo } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { RootRouter } from '@/routers/root-router';

type RouterOutputs = inferRouterOutputs<RootRouter>;
type SessionContainerTelemetryResult =
  RouterOutputs['admin']['sessionTraces']['getContainerMetrics'];
export type SessionContainerInfo = NonNullable<SessionContainerTelemetryResult['info']>;
type SessionContainerMetrics = SessionContainerTelemetryResult['metrics'];
type MetricsQueryState = {
  isLoading: boolean;
  isError: boolean;
  error?: { message: string } | null;
  data?: SessionContainerMetrics;
};

function formatBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '-';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount >= 10 || unit === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`;
}

function formatPercent(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '-' : `${(value * 100).toFixed(1)}%`;
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function containerMetricSeriesLabel(windowKey: string, placementId: string): string {
  const placement = placementId.length > 12 ? `${placementId.slice(0, 8)}...` : placementId;
  const window = windowKey.length > 12 ? `${windowKey.slice(0, 8)}...` : windowKey;
  return `${placement} · ${window}`;
}

type ContainerTelemetryMetrics = Extract<SessionContainerMetrics, { available: true }>;
export type ContainerTelemetryRow = ContainerTelemetryMetrics['rows'][number];

const SERIES_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
];

const EMPTY_ROWS: readonly ContainerTelemetryRow[] = [];

const CHART_MARGIN = { top: 8, right: 12, left: 0, bottom: 0 };
const AXIS_TICK_STYLE = { fontSize: 10 };
const CAPACITY_LABEL = { value: 'Capacity', position: 'insideTopRight' as const, fontSize: 10 };

const formatTimeTick = (value: unknown) => formatTime(String(value));
const formatMemoryTick = (value: unknown) => `${Number(value).toFixed(1)} GiB`;
const formatCpuTick = (value: unknown) => `${Number(value).toFixed(0)}%`;
const formatMemoryTooltip = (value: unknown, name: unknown) => [
  `${Number(value).toFixed(2)} GiB`,
  String(name),
];
const formatCpuTooltip = (value: unknown, name: unknown) => [
  `${Number(value).toFixed(1)}%`,
  String(name),
];
const formatTooltipLabel = (label: unknown) => new Date(String(label)).toLocaleString();

export function deriveMemoryCapacity(intervals: SessionContainerInfo['intervals']): number | null {
  if (intervals.length === 0) return null;
  const capacities = new Set<number>();
  let shared: number | null = null;
  for (const interval of intervals) {
    if (!interval.capacity) return null;
    const memoryBytes = interval.capacity.memoryBytes;
    if (shared === null) shared = memoryBytes;
    capacities.add(memoryBytes);
    if (capacities.size > 1) return null;
  }
  return shared;
}

export function deriveContainerTelemetry(rows: readonly ContainerTelemetryRow[]) {
  const placementsByWindow = new Map<string, Set<string>>();
  const placements = new Set<string>();
  const parsedTimestamps = new Map<string, number>();
  let peakMemory: number | null = null;
  let peakCpuP95: number | null = null;

  for (const row of rows) {
    const windowPlacements = placementsByWindow.get(row.windowKey) ?? new Set<string>();
    windowPlacements.add(row.placementId);
    placementsByWindow.set(row.windowKey, windowPlacements);
    placements.add(row.placementId);
    if (!parsedTimestamps.has(row.timestamp)) {
      parsedTimestamps.set(row.timestamp, Date.parse(row.timestamp));
    }
    if (row.max.memory !== null) {
      peakMemory = Math.max(peakMemory ?? 0, row.max.memory);
    }
    if (row.quantiles.cpuUtilizationP95 !== null) {
      peakCpuP95 = Math.max(peakCpuP95 ?? 0, row.quantiles.cpuUtilizationP95);
    }
  }

  let nextSeriesIndex = 0;
  const series = [...placementsByWindow].flatMap(([windowKey, windowPlacements]) =>
    [...windowPlacements].map(placementId => {
      const seriesIndex = nextSeriesIndex;
      nextSeriesIndex += 1;
      return {
        windowKey,
        placementId,
        label: containerMetricSeriesLabel(windowKey, placementId),
        color: SERIES_COLORS[seriesIndex % SERIES_COLORS.length],
        memoryMaxKey: `memoryMax${seriesIndex}`,
        memoryP95Key: `memoryP95${seriesIndex}`,
        cpuAverageKey: `cpuAverage${seriesIndex}`,
        cpuP95Key: `cpuP95${seriesIndex}`,
      };
    })
  );
  const seriesByWindow = new Map<string, Map<string, (typeof series)[number]>>();
  for (const item of series) {
    const windowPlacements = seriesByWindow.get(item.windowKey) ?? new Map();
    windowPlacements.set(item.placementId, item);
    seriesByWindow.set(item.windowKey, windowPlacements);
  }

  const chartPoints = new Map<string, Record<string, string | number | null>>();
  for (const row of rows) {
    const point = chartPoints.get(row.timestamp) ?? {
      timestamp: row.timestamp,
    };
    const item = seriesByWindow.get(row.windowKey)?.get(row.placementId);
    if (item) {
      point[item.memoryMaxKey] = row.max.memory === null ? null : row.max.memory / 1024 ** 3;
      point[item.memoryP95Key] =
        row.quantiles.memoryP95 === null ? null : row.quantiles.memoryP95 / 1024 ** 3;
      point[item.cpuAverageKey] =
        row.avg.cpuUtilization === null ? null : row.avg.cpuUtilization * 100;
      point[item.cpuP95Key] =
        row.quantiles.cpuUtilizationP95 === null ? null : row.quantiles.cpuUtilizationP95 * 100;
    }
    chartPoints.set(row.timestamp, point);
  }
  const chartData = [...chartPoints.entries()]
    .sort(
      ([leftTimestamp], [rightTimestamp]) =>
        (parsedTimestamps.get(leftTimestamp) ?? 0) - (parsedTimestamps.get(rightTimestamp) ?? 0)
    )
    .map(([, point]) => point);

  return {
    series,
    chartData,
    peakMemory,
    peakCpuP95,
    placementCount: placements.size,
  };
}

export const SessionContainerTelemetryContent = memo(function SessionContainerTelemetryContent({
  info,
  metricsQuery,
}: {
  info: SessionContainerInfo;
  metricsQuery: MetricsQueryState;
}) {
  const metrics = metricsQuery.data;
  const rows = metrics?.available ? metrics.rows : EMPTY_ROWS;
  const latestInterval = info.intervals.at(-1);
  const memoryCapacity = useMemo(() => deriveMemoryCapacity(info.intervals), [info.intervals]);
  const { series, chartData, peakMemory, peakCpuP95, placementCount } = useMemo(
    () => deriveContainerTelemetry(rows),
    [rows]
  );

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>Container Metrics</CardTitle>
            <CardDescription>
              Cloudflare workload samples for the container intervals attributed to this session
            </CardDescription>
          </div>
          <Badge variant="outline">
            {info.scope === 'isolated'
              ? 'Isolated container'
              : info.scope === 'shared'
                ? 'Shared container'
                : 'Unknown container scope'}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {info.scope === 'shared' && (
          <Alert>
            <AlertDescription>
              This container is shared. Workload samples may include activity from other sessions.
            </AlertDescription>
          </Alert>
        )}

        {metricsQuery.isLoading ? (
          <div className="space-y-4" role="status" aria-label="Loading container metrics">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {Array.from({ length: 4 }, (_, index) => (
                <Skeleton key={index} className="h-16" />
              ))}
            </div>
            <Skeleton className="h-64" />
          </div>
        ) : metricsQuery.isError ? (
          <Alert variant="destructive">
            <AlertDescription>
              {metricsQuery.error?.message ?? 'Container metrics failed to load.'}
            </AlertDescription>
          </Alert>
        ) : !metrics?.available ? (
          <p className="text-muted-foreground text-sm">
            {metrics?.reason === 'no_provider_identity'
              ? 'No Cloudflare instance identity was recorded for these container intervals.'
              : metrics?.reason === 'no_overlapping_intervals'
                ? 'No container intervals overlap the recorded session activity window.'
                : metrics?.reason === 'ambiguous_application'
                  ? 'Cloudflare returned more than one container application for this instance ID.'
                  : metrics?.reason === 'no_container_intervals'
                    ? 'No metered container intervals were recorded for this session.'
                    : 'Container metrics are not available for this session.'}
          </p>
        ) : rows.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No Cloudflare workload samples are available for these container intervals.
          </p>
        ) : (
          <>
            {metrics.partial && (
              <Alert>
                <AlertDescription>
                  Cloudflare returned partial metrics. {metrics.issues.join(' ')}
                </AlertDescription>
              </Alert>
            )}

            <div className="border-border grid overflow-hidden rounded-lg border sm:grid-cols-2 lg:grid-cols-4">
              <div className="p-3">
                <p className="text-muted-foreground text-xs">Peak memory</p>
                <p className="mt-1 font-mono text-sm tabular-nums">
                  {formatBytes(peakMemory)}
                  {memoryCapacity ? ` / ${formatBytes(memoryCapacity)}` : ''}
                </p>
              </div>
              <div className="border-border p-3 sm:border-l">
                <p className="text-muted-foreground text-xs">Peak CPU P95</p>
                <p className="mt-1 font-mono text-sm tabular-nums">{formatPercent(peakCpuP95)}</p>
              </div>
              <div className="border-border p-3 lg:border-l">
                <p className="text-muted-foreground text-xs">Placements</p>
                <p className="mt-1 font-mono text-sm tabular-nums">{placementCount}</p>
              </div>
              <div className="border-border p-3 sm:border-l">
                <p className="text-muted-foreground text-xs">Container intervals</p>
                <p className="mt-1 font-mono text-sm tabular-nums">{info.intervals.length}</p>
              </div>
            </div>

            <div className="grid gap-6 xl:grid-cols-2">
              <figure className="space-y-2">
                <h3 className="text-sm font-medium">Memory</h3>
                <div
                  className="h-64 w-full"
                  role="img"
                  aria-label="Container memory usage over time"
                >
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={chartData} margin={CHART_MARGIN}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                      <XAxis
                        dataKey="timestamp"
                        tick={AXIS_TICK_STYLE}
                        tickFormatter={formatTimeTick}
                        minTickGap={24}
                      />
                      <YAxis tick={AXIS_TICK_STYLE} tickFormatter={formatMemoryTick} width={62} />
                      <Tooltip
                        formatter={formatMemoryTooltip}
                        labelFormatter={formatTooltipLabel}
                      />
                      <Legend />
                      {memoryCapacity && (
                        <ReferenceLine
                          y={memoryCapacity / 1024 ** 3}
                          stroke="var(--destructive)"
                          strokeDasharray="4 4"
                          label={CAPACITY_LABEL}
                        />
                      )}
                      {series.flatMap(item => [
                        <Line
                          key={item.memoryMaxKey}
                          type="monotone"
                          dataKey={item.memoryMaxKey}
                          stroke={item.color}
                          strokeWidth={2}
                          dot={false}
                          connectNulls={false}
                          isAnimationActive={false}
                          name={`${item.label} max`}
                        />,
                        <Line
                          key={item.memoryP95Key}
                          type="monotone"
                          dataKey={item.memoryP95Key}
                          stroke={item.color}
                          strokeWidth={1.5}
                          strokeDasharray="4 2"
                          dot={false}
                          connectNulls={false}
                          isAnimationActive={false}
                          name={`${item.label} P95`}
                        />,
                      ])}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </figure>

              <figure className="space-y-2">
                <h3 className="text-sm font-medium">CPU Utilization</h3>
                <div
                  className="h-64 w-full"
                  role="img"
                  aria-label="Container CPU utilization over time"
                >
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={chartData} margin={CHART_MARGIN}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                      <XAxis
                        dataKey="timestamp"
                        tick={AXIS_TICK_STYLE}
                        tickFormatter={formatTimeTick}
                        minTickGap={24}
                      />
                      <YAxis tick={AXIS_TICK_STYLE} tickFormatter={formatCpuTick} width={48} />
                      <Tooltip formatter={formatCpuTooltip} labelFormatter={formatTooltipLabel} />
                      <Legend />
                      {series.flatMap(item => [
                        <Line
                          key={item.cpuAverageKey}
                          type="monotone"
                          dataKey={item.cpuAverageKey}
                          stroke={item.color}
                          strokeWidth={2}
                          dot={false}
                          connectNulls={false}
                          isAnimationActive={false}
                          name={`${item.label} average`}
                        />,
                        <Line
                          key={item.cpuP95Key}
                          type="monotone"
                          dataKey={item.cpuP95Key}
                          stroke={item.color}
                          strokeWidth={1.5}
                          strokeDasharray="4 2"
                          dot={false}
                          connectNulls={false}
                          isAnimationActive={false}
                          name={`${item.label} P95`}
                        />,
                      ])}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </figure>
            </div>

            <details>
              <summary className="text-sm font-medium">Metric samples ({rows.length})</summary>
              <div className="mt-3 overflow-x-auto">
                <Table>
                  <caption className="sr-only">
                    Cloudflare container workload metric samples
                  </caption>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Time</TableHead>
                      <TableHead>Memory max</TableHead>
                      <TableHead>Memory P95</TableHead>
                      <TableHead>CPU avg</TableHead>
                      <TableHead>CPU P95</TableHead>
                      <TableHead>Disk</TableHead>
                      <TableHead>RX / TX</TableHead>
                      <TableHead>Placement</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((row, index) => (
                      <TableRow
                        key={`${row.windowKey}-${row.timestamp}-${row.placementId}-${index}`}
                      >
                        <TableCell className="whitespace-nowrap font-mono text-xs">
                          {new Date(row.timestamp).toLocaleString()}
                        </TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">
                          {formatBytes(row.max.memory)}
                        </TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">
                          {formatBytes(row.quantiles.memoryP95)}
                        </TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">
                          {formatPercent(row.avg.cpuUtilization)}
                        </TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">
                          {formatPercent(row.quantiles.cpuUtilizationP95)}
                        </TableCell>
                        <TableCell className="font-mono text-xs tabular-nums">
                          {formatBytes(row.max.diskUsage)}
                        </TableCell>
                        <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums">
                          {formatBytes(row.sum.rxBytes)} / {formatBytes(row.sum.txBytes)}
                        </TableCell>
                        <TableCell className="font-mono text-xs">{row.placementId}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </details>
          </>
        )}

        {latestInterval?.capacitySource === 'configured' && (
          <p className="text-muted-foreground text-xs">
            Capacity is inferred from the recorded container service for this historical interval.
          </p>
        )}
      </CardContent>
    </Card>
  );
});
