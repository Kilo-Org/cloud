'use client';

import { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import type { ComparisonOption, CumulativeCostSeries } from './auto-model-dashboard-data';

const SVG_W = 500;
const SVG_H = 160;

function formatShortUsd(amount: number): string {
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';
  if (abs >= 1000) return `${sign}$${(abs / 1000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  if (abs >= 10) return `${sign}$${Math.round(abs).toLocaleString()}`;
  return `${sign}$${abs.toFixed(2)}`;
}

function formatDayShort(isoDay: string): string {
  const parsed = new Date(`${isoDay}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return isoDay;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}

function computeNiceTicks(maxVal: number): { max: number; ticks: number[] } {
  const safeMax = Math.max(maxVal, 0.01);
  const magnitude = Math.pow(10, Math.floor(Math.log10(safeMax)));
  const ratio = safeMax / magnitude;
  const step = magnitude * (ratio > 5 ? 2 : ratio > 2 ? 1 : 0.5);
  const niceMax = Math.ceil((safeMax * 1.08) / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= niceMax + step * 0.001; v += step) {
    ticks.push(Number(v.toFixed(6)));
  }
  return { max: niceMax, ticks };
}

export function CumulativeCostChartCard({
  loading,
  series,
  comparison,
  comparisonOptions,
  onComparisonChange,
  baselineUnavailableReason,
}: {
  readonly loading: boolean;
  readonly series: CumulativeCostSeries;
  readonly comparison: ComparisonOption;
  readonly comparisonOptions: readonly ComparisonOption[];
  readonly onComparisonChange: (id: string) => void;
  readonly baselineUnavailableReason: 'spend' | 'coverage' | 'benchmark' | null;
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const points = series.points;
  const maxVal = Math.max(
    series.totalAutoBilledUsd,
    series.totalBaselineUsd ?? 0,
    ...points.map(p => Math.max(p.cumAutoUsd, p.cumBaselineUsd ?? 0)),
    0.01
  );
  const { max, ticks } = computeNiceTicks(maxVal);

  const xFor = (index: number) =>
    points.length <= 1 ? SVG_W : (index * SVG_W) / (points.length - 1);
  const yFor = (val: number) => SVG_H - (val / max) * SVG_H;

  const autoCoords = points.map((p, i) => `${xFor(i)},${yFor(p.cumAutoUsd)}`);
  const baselinePoints = points
    .map((p, i) => (p.cumBaselineUsd !== null ? { i, v: p.cumBaselineUsd } : null))
    .filter((item): item is { i: number; v: number } => item !== null);
  const baselineCoords = baselinePoints.map(({ i, v }) => `${xFor(i)},${yFor(v)}`);

  const areaPath =
    baselinePoints.length > 0 && points.length > 0
      ? `M${baselineCoords.join(' L')} L${baselinePoints
          .slice()
          .reverse()
          .map(({ i }) => `${xFor(i)},${yFor(points[i].cumAutoUsd)}`)
          .join(' L')} Z`
      : null;

  const lastPoint = points.at(-1);
  const gapTopPct =
    lastPoint && lastPoint.cumBaselineUsd !== null
      ? (yFor(Math.max(lastPoint.cumBaselineUsd, lastPoint.cumAutoUsd)) / SVG_H) * 100
      : null;
  const gapBottomPct =
    lastPoint && lastPoint.cumBaselineUsd !== null
      ? 100 - (yFor(Math.min(lastPoint.cumBaselineUsd, lastPoint.cumAutoUsd)) / SVG_H) * 100
      : null;

  const hovered = hoveredIndex !== null ? points[hoveredIndex] : null;
  const firstDay = points[0]?.day;
  const lastDay = lastPoint?.day;

  return (
    <Card className="flex flex-col gap-0" data-testid="auto-model-cost-chart">
      <CardHeader className="flex flex-row items-center justify-between gap-2 pb-3">
        <CardTitle className="truncate text-sm font-semibold">
          Cost vs{' '}
          <span className={comparison.isMono ? 'font-mono text-[13px]' : undefined}>
            {comparison.label}
          </span>
        </CardTitle>
        {comparisonOptions.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground h-7 px-2 text-xs font-normal"
                data-action="auto-model-change-comparison"
              >
                Change
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuRadioGroup value={comparison.id} onValueChange={onComparisonChange}>
                {comparisonOptions.map(option => (
                  <DropdownMenuRadioItem
                    key={option.id}
                    value={option.id}
                    className="flex flex-col items-start gap-0.5 py-2"
                  >
                    <span className={option.isMono ? 'font-mono text-xs' : 'text-xs font-medium'}>
                      {option.label}
                    </span>
                    <span className="text-muted-foreground text-[11px]">{option.description}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-3">
        {loading ? (
          <Skeleton className="h-44 w-full" />
        ) : points.length === 0 || !series.hasCoveredDays ? (
          <div className="border-border bg-surface-inset/50 text-muted-foreground flex min-h-44 flex-col items-center justify-center rounded-lg border p-6 text-center text-xs">
            <p className="text-foreground font-medium">No covered Auto Model cost data yet</p>
            <p className="mt-1 max-w-sm">
              {baselineUnavailableReason
                ? 'Savings baseline data is temporarily unavailable. Check back once hourly rollups settle.'
                : 'Cumulative Auto Model cost vs baseline will appear once settled Auto Model hours are recorded in this period.'}
            </p>
          </div>
        ) : (
          <>
            <div className="relative flex min-h-48 flex-1 gap-2">
              <div className="relative w-11 shrink-0 select-none">
                {ticks.map(v => (
                  <span
                    key={v}
                    style={{ bottom: `${(v / max) * 100}%` }}
                    className="text-muted-foreground absolute right-0 translate-y-1/2 font-mono text-[11px] tabular-nums"
                  >
                    {formatShortUsd(v)}
                  </span>
                ))}
              </div>

              <div className="relative flex-1">
                <svg
                  viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                  preserveAspectRatio="none"
                  role="img"
                  aria-label={`Cumulative cost, Auto Model vs ${comparison.label}`}
                  className="absolute inset-0 h-full w-full overflow-visible"
                  onMouseMove={event => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    if (rect.width <= 0 || points.length === 0) return;
                    const ratio = Math.max(
                      0,
                      Math.min(1, (event.clientX - rect.left) / rect.width)
                    );
                    setHoveredIndex(Math.round(ratio * (points.length - 1)));
                  }}
                  onMouseLeave={() => setHoveredIndex(null)}
                >
                  {ticks.map(v => (
                    <line
                      key={v}
                      x1={0}
                      x2={SVG_W}
                      y1={yFor(v)}
                      y2={yFor(v)}
                      stroke={v === 0 ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.06)'}
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                  {areaPath && (
                    <path
                      d={areaPath}
                      fill="#ffdd00"
                      fillOpacity={
                        series.totalSavingsUsd !== null && series.totalSavingsUsd < 0 ? 0.04 : 0.08
                      }
                    />
                  )}
                  {baselineCoords.length > 1 && (
                    <polyline
                      points={baselineCoords.join(' ')}
                      stroke="#a3a3a3"
                      strokeWidth={1.5}
                      strokeDasharray="4 4"
                      fill="none"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {autoCoords.length > 1 && (
                    <polyline
                      points={autoCoords.join(' ')}
                      stroke="#ffdd00"
                      strokeWidth={2}
                      fill="none"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {hoveredIndex !== null && (
                    <line
                      x1={xFor(hoveredIndex)}
                      x2={xFor(hoveredIndex)}
                      y1={0}
                      y2={SVG_H}
                      stroke="rgba(255,255,255,0.28)"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                </svg>

                {gapTopPct !== null &&
                  gapBottomPct !== null &&
                  series.totalSavingsUsd !== null &&
                  Math.abs(series.totalSavingsUsd) >= 0.01 && (
                    <div
                      style={{
                        top: `${Math.max(0, gapTopPct)}%`,
                        bottom: `${Math.max(0, gapBottomPct)}%`,
                      }}
                      className="pointer-events-none absolute -right-1 flex items-center border-r-2 border-[#ffdd00]/60"
                    >
                      <span className="bg-card/90 text-primary absolute right-2 rounded px-1.5 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap tabular-nums">
                        {series.totalSavingsUsd >= 0
                          ? `~${formatShortUsd(series.totalSavingsUsd)} saved`
                          : `+${formatShortUsd(Math.abs(series.totalSavingsUsd))} vs baseline`}
                      </span>
                    </div>
                  )}

                {hovered && (
                  <div
                    className="bg-popover text-popover-foreground border-border pointer-events-none absolute top-1 left-2 rounded-md border px-2.5 py-1.5 text-xs shadow-md"
                    data-testid="auto-model-cost-chart-tooltip"
                  >
                    <span className="font-medium">{formatDayShort(hovered.day)}</span>
                    {hovered.partial && (
                      <span className="text-muted-foreground ml-1">(partial day)</span>
                    )}
                    <span className="text-muted-foreground mx-1.5">·</span>
                    <span className="font-mono tabular-nums">
                      Auto {formatShortUsd(hovered.cumAutoUsd)}
                    </span>
                    {hovered.cumBaselineUsd !== null && (
                      <>
                        <span className="text-muted-foreground mx-1.5">·</span>
                        <span className="text-muted-foreground font-mono tabular-nums">
                          Est. ~{formatShortUsd(hovered.cumBaselineUsd)}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            {firstDay && lastDay && (
              <div className="text-muted-foreground flex justify-between pl-13 text-[11px]">
                <span>{formatDayShort(firstDay)}</span>
                <span>{formatDayShort(lastDay)}</span>
              </div>
            )}

            <div className="text-muted-foreground flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
              <span className="inline-flex items-center gap-2">
                <span className="inline-block h-0.5 w-3 bg-[#ffdd00]" aria-hidden="true" />
                <span>
                  Auto Model ·{' '}
                  <span className="font-mono tabular-nums">
                    {formatShortUsd(series.totalAutoBilledUsd)}
                  </span>{' '}
                  covered
                </span>
              </span>
              {series.totalBaselineUsd !== null && (
                <span className="inline-flex items-center gap-2">
                  <span
                    className="border-muted-foreground inline-block h-0 w-3 border-t-[1.5px] border-dashed"
                    aria-hidden="true"
                  />
                  <span>
                    Estimated on {comparison.shortLabel} ·{' '}
                    <span className="font-mono tabular-nums">
                      ~{formatShortUsd(series.totalBaselineUsd)}
                    </span>
                  </span>
                </span>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
