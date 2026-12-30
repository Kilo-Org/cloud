import { Fragment, isValidElement, type ReactElement, type ReactNode } from 'react';
import { View, type ViewProps } from 'react-native';

import { cn } from '@/lib/utils';

/**
 * A separator starts where the row's text starts: after the 14pt gutter, the
 * 30pt tile and the 10.5pt gap. A group without tiles insets to the gutter.
 */
const SEPARATOR_AFTER_TILE_CLASS = 'ms-[54.5px]';

/** The surface and rounded ends of a grouped item, by its place in the group. */
const GROUPED_SURFACE_CLASS = {
  only: 'rounded-xl',
  first: 'rounded-t-xl',
  middle: '',
  last: 'rounded-b-xl',
} as const;

/** Where a grouped cell sits in its group, for its rounded ends and separator. */
export type RowGroupPosition = 'only' | 'first' | 'middle' | 'last';

/**
 * The {@link RowGroupPosition} of a cell from the two facts a virtualized list
 * already knows about it: whether it opens its group and whether it closes it.
 */
export function rowGroupPosition({
  first,
  last,
}: {
  first: boolean;
  last: boolean;
}): RowGroupPosition {
  if (first) {
    return last ? 'only' : 'first';
  }
  return last ? 'last' : 'middle';
}

type RowGroupProps = {
  /**
   * The rows lead with a 30pt icon tile, so every separator starts after it
   * instead of at the gutter. Leave it off for value-only rows.
   */
  leadingTile?: boolean;
  className?: string;
  children: ReactNode;
};

type GroupedRow = {
  key: string;
  row: ReactNode;
};

/**
 * The rows a group's children hold, in order, with arrays and fragments
 * expanded.
 *
 * A caller that keeps its conditional rows in a fragment passes one child to
 * React but several rows to the card, and a fragment is not an array: without
 * expanding it the group draws one child and no hairline between the rows
 * inside, so the same rows get separators or not depending on how the caller
 * spelled them.
 */
function groupRows(children: ReactNode): GroupedRow[] {
  const rows: GroupedRow[] = [];
  collectChildren(children, [], rows);
  return rows;
}

function isNodeArray(node: ReactNode): node is readonly ReactNode[] {
  return Array.isArray(node);
}

/** Add the children of an array or single child, descending into arrays and fragments. */
function collectChildren(children: ReactNode, scope: readonly string[], rows: GroupedRow[]): void {
  const nodes: readonly ReactNode[] = isNodeArray(children) ? children : [children];
  for (const [index, node] of nodes.entries()) {
    if (node !== null && node !== undefined && node !== true && node !== false) {
      if (isNodeArray(node)) {
        collectChildren(node, [...scope, `i:${index}`], rows);
      } else if (isFragmentElement(node)) {
        const segment = node.key === null ? `i:${index}` : `e:${node.key}`;
        collectChildren(node.props.children, [...scope, segment], rows);
      } else {
        const segment = isValidElement(node) && node.key !== null ? `e:${node.key}` : `i:${index}`;
        rows.push({ key: JSON.stringify([...scope, segment]), row: node });
      }
    }
  }
}

function isFragmentElement(row: ReactNode): row is ReactElement<{ children?: ReactNode }> {
  return isValidElement(row) && (row.type as unknown) === Fragment;
}

/**
 * The grouped settings card: one rounded surface per section, a hairline
 * between consecutive rows and none after the last. Rows never draw their own
 * divider.
 *
 * A virtualized list cannot pass its rows as one child array, so it renders
 * `RowGroupItem` per cell instead; both draw the same surface and separator.
 */
export function RowGroup({ leadingTile = false, className, children }: Readonly<RowGroupProps>) {
  const rows = groupRows(children);
  return (
    <View className={cn('overflow-hidden rounded-xl bg-secondary', className)}>
      {rows.map(({ key, row }, index) => (
        <Fragment key={key}>
          {row}
          {index < rows.length - 1 ? (
            <View
              className={cn(
                'border-b-[0.5px] border-hair-soft',
                leadingTile ? SEPARATOR_AFTER_TILE_CLASS : 'ms-4'
              )}
            />
          ) : null}
        </Fragment>
      ))}
    </View>
  );
}

type RowGroupItemProps = {
  /**
   * Where this row sits in its section: `only` for a one-row section, `first`
   * to round the top, `middle` for any row between, `last` to round the bottom.
   * Each cell draws its own end, so a recycled list keeps the grouped look.
   */
  position: RowGroupPosition;
  /** The row leads with a 30pt tile, so its separator starts after it. */
  leadingTile?: boolean;
  className?: string;
  /** Reports the cell's laid-out height, hairline included, to a measuring list. */
  onLayout?: ViewProps['onLayout'];
  children: ReactNode;
};

/**
 * One cell of a grouped section inside a virtualized list (`FlashList`).
 *
 * `RowGroup` draws a section's surface and separators around an array of rows;
 * a virtualized list renders its cells one at a time, so each cell carries its
 * own rounded end, surface and trailing hairline instead. The row inside stays
 * a plain row primitive with no divider of its own.
 */
export function RowGroupItem({
  position,
  leadingTile = false,
  className,
  onLayout,
  children,
}: Readonly<RowGroupItemProps>) {
  return (
    <View
      className={cn('overflow-hidden bg-secondary', GROUPED_SURFACE_CLASS[position], className)}
      onLayout={onLayout}
    >
      {children}
      {position === 'first' || position === 'middle' ? (
        <View
          className={cn(
            'border-b-[0.5px] border-hair-soft',
            leadingTile ? SEPARATOR_AFTER_TILE_CLASS : 'ms-4'
          )}
        />
      ) : null}
    </View>
  );
}
