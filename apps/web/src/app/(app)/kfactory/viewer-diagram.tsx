import Link from 'next/link';
import type { KFactoryTaskUnit } from '@/lib/kfactory/tasks';
import { cn } from '@/lib/utils';
import {
  layoutDependencies,
  NODE_HEIGHT,
  NODE_WIDTH,
  ROW_GAP,
  type DependencyEdge,
} from './viewer-graph';
import { Notice } from './viewer-ui';

function arrowPath({ from, to, viaX }: DependencyEdge) {
  const bottom = from.y + NODE_HEIGHT;
  const offset = viaX === null ? (to.x - from.x) / 6 : Math.sign(viaX) * (NODE_WIDTH / 2 - 16);
  const start = from.x + (from.childCount > 1 ? offset : 0);
  const end = to.x + (to.parents.length > 1 ? (viaX === null ? -offset : offset) : 0);
  const bend = (ROW_GAP * 2) / 3;
  let path = `M${start} ${bottom}`;
  if (viaX !== null) {
    path += ` C${start} ${bottom + bend} ${viaX} ${bottom + ROW_GAP - bend} ${viaX} ${bottom + ROW_GAP} V${to.y - ROW_GAP}`;
  }
  path += ` C${viaX ?? start} ${to.y - ROW_GAP + bend} ${end} ${to.y - bend} ${end} ${to.y - 8}`;
  return `${path} V${to.y - 2} m-4 -4 4 4 4 -4`;
}

function rem(px: number) {
  return `${px / 16}rem`;
}

export function DependencyDiagram({
  units,
  visibleIds,
  readyIds,
  focusedId,
  unitHref,
}: {
  units: KFactoryTaskUnit[];
  visibleIds: string[];
  readyIds: string[];
  focusedId?: string;
  unitHref: (id: string) => string;
}) {
  const graph = layoutDependencies(units, visibleIds);
  if (!graph) return <Notice tone="unavailable">The unit dependencies contain a cycle.</Notice>;
  const { nodes, edges, width, height } = graph;
  if (!nodes.length) return <Notice tone="empty">No work units to display.</Notice>;
  const ready = new Set(readyIds);

  return (
    <div
      role="region"
      aria-label="Unit dependency diagram"
      tabIndex={0}
      className="max-h-[65dvh] w-full min-w-0 max-w-full overflow-auto overscroll-x-contain rounded-md border border-border bg-surface-inset [contain:inline-size] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <div
        className="relative mx-auto"
        style={{
          width: '100%',
          minWidth: rem(width * 0.68),
          maxWidth: rem(width),
          height: rem(height),
        }}
      >
        {edges.length > 0 && (
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 size-full"
            viewBox={`${-width / 2} 0 ${width} ${height}`}
            preserveAspectRatio="none"
            fill="none"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {edges.map(edge => {
              const from = edge.from.unit.id;
              const to = edge.to.unit.id;
              return (
                <path
                  key={`${from}:${to}`}
                  data-from={from}
                  data-to={to}
                  vectorEffect="non-scaling-stroke"
                  className={
                    from === focusedId || to === focusedId
                      ? 'stroke-link'
                      : 'stroke-muted-foreground'
                  }
                  d={arrowPath(edge)}
                />
              );
            })}
          </svg>
        )}
        {nodes.map(({ unit, outside, parents, x, y }) => {
          const summary =
            unit.description
              .trim()
              .split(/[\r\n]/, 1)[0]
              .slice(0, 120) || 'No description';
          const isReady = ready.has(unit.id);
          const status = isReady ? 'Ready' : 'Waiting';
          const focused = unit.id === focusedId;
          return (
            <Link
              key={unit.id}
              prefetch={false}
              href={unitHref(unit.id)}
              data-unit-id={unit.id}
              aria-current={focused || undefined}
              aria-label={`Inspect unit ${unit.id}: ${summary}, state ${unit.state}, ${status}${outside ? ', outside milestone' : ''}`}
              aria-description={
                parents.length ? `Depends on ${parents.map(p => p.unit.id).join(', ')}` : undefined
              }
              style={{
                left: `${(100 * (width / 2 + x - NODE_WIDTH / 2)) / width}%`,
                top: rem(y),
                width: `${(100 * NODE_WIDTH) / width}%`,
                height: rem(NODE_HEIGHT),
              }}
              className={cn(
                'group absolute flex scroll-m-4 flex-col justify-between gap-1 rounded-md border border-border-strong bg-surface-raised px-2 py-2 text-xs text-foreground hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-surface-selected sm:px-3',
                outside && 'border-dashed bg-background',
                focused && 'border-link bg-surface-selected'
              )}
            >
              <span className="flex items-center justify-between gap-2">
                <code
                  className="truncate font-mono text-link group-hover:underline"
                  title={unit.id}
                >
                  {unit.id}
                </code>
                {outside && (
                  <span className="truncate text-muted-foreground" title="Outside milestone">
                    Outside milestone
                  </span>
                )}
              </span>
              <span
                className="line-clamp-2 text-sm leading-4 font-medium wrap-anywhere"
                title={summary}
              >
                {summary}
              </span>
              <span className="flex items-center justify-between gap-2 text-muted-foreground">
                <span className="truncate" title={unit.state}>
                  {unit.state}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <span
                    className={cn(
                      'size-1.5 rounded-full',
                      isReady ? 'bg-kfactory-success-icon' : 'bg-kfactory-warning-icon'
                    )}
                  />
                  {status}
                </span>
              </span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
