'use client';
import type { ReactNode, ComponentType, KeyboardEvent } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { BackgroundChart } from './BackgroundChart';

type MetricCardProps = {
  title: string;
  value: ReactNode;
  icon?: ComponentType<{ className?: string }>;
  sparkline?: [number[], number[]];
  color?: string;
  loading?: boolean;
  selected?: boolean;
  onClick?: () => void;
  subtext?: ReactNode;
  className?: string;
};

export function MetricCard({
  title,
  value,
  icon: IconComponent,
  sparkline,
  color = '#3b82f6',
  loading,
  selected,
  onClick,
  subtext,
  className,
}: MetricCardProps) {
  const clickable = !!onClick;
  const handleKeyDown = clickable
    ? (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onClick?.();
        }
      }
    : undefined;

  return (
    <Card
      className={cn(
        'relative overflow-hidden transition-colors duration-200 motion-reduce:transition-none',
        clickable && [
          'cursor-pointer pointer-coarse:min-h-11',
          selected ? 'hover:bg-surface-selected' : 'hover:bg-surface-hover',
          'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none',
        ],
        selected ? 'bg-surface-selected ring-2 ring-link' : '',
        className
      )}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-pressed={clickable ? !!selected : undefined}
    >
      {sparkline && (
        <BackgroundChart
          data={sparkline}
          color={color}
          className={cn('transition-opacity duration-200', selected ? 'opacity-100' : 'opacity-80')}
        />
      )}
      <CardHeader className="relative z-[1] flex flex-row items-center gap-2 space-y-0 px-4 pt-3 pb-1">
        {IconComponent && (
          <IconComponent
            className={cn(
              'size-4 shrink-0',
              selected ? 'text-foreground' : 'text-muted-foreground'
            )}
          />
        )}
        <CardTitle
          className={cn(
            'text-muted-foreground text-sm font-medium whitespace-nowrap',
            selected && 'text-foreground'
          )}
        >
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="relative z-[1] px-4 pt-0 pb-3">
        <div className="font-mono text-xl leading-7 font-semibold tracking-tight tabular-nums transition-colors duration-200 motion-reduce:transition-none">
          {loading ? <Skeleton className="h-7 w-20" /> : value}
        </div>
        {/* The subtext row is reserved while the value is loading: the card
            grows by this line when its data arrives, and reserving it here is
            what keeps the card — and the summary row and everything below it —
            from moving at that moment. `min-h-4` matches the `text-xs`
            line-height the loaded row occupies. The row is always rendered,
            not only while loading or when there is a subtext: a card that ends
            up with no subtext would otherwise drop this line the moment its
            data lands and move everything below it. */}
        <div
          className={cn(
            'text-muted-foreground mt-1 min-h-4 text-xs tabular-nums',
            selected && 'text-foreground'
          )}
        >
          {subtext}
        </div>
      </CardContent>
    </Card>
  );
}
