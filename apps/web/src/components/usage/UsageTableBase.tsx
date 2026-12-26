'use client';
import React, { useEffect, useMemo, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { ChevronDown, ChevronRight, ChevronUp, ChevronsUpDown } from 'lucide-react';

export type SortDirection = 'asc' | 'desc';

export type UsageTableColumn = {
  key: string;
  label: string;
  align?: 'left' | 'right';
  render?: (value: unknown, row: UsageTableRow) => React.ReactNode;
  /** When false on a sortable table, this column cannot be sorted. */
  sortable?: boolean;
  /** Custom accessor used when sorting; defaults to row[column.key]. */
  sortAccessor?: (row: UsageTableRow) => string | number | null | undefined;
};

export type UsageTableRow = {
  [key: string]: unknown;
  expandable?: boolean;
  expandedContent?: UsageTableRow[];
};

type UsageTableBaseProps = {
  title: string;
  columns: UsageTableColumn[];
  data: UsageTableRow[];
  emptyMessage?: string;
  /** Shows skeleton rows instead of the data or the empty message. */
  loading?: boolean;
  headerContent?: React.ReactNode;
  /** Shown under the title. */
  description?: React.ReactNode;
  headerActions?: React.ReactNode;
  /** When true, column headers become clickable to toggle sort. */
  sortable?: boolean;
  /** Initial sort state when sortable is true. */
  defaultSort?: { key: string; direction: SortDirection };
};

export function UsageTableBase({
  title,
  columns,
  data,
  emptyMessage = 'No data available',
  loading = false,
  headerContent,
  description,
  headerActions,
  sortable = false,
  defaultSort,
}: UsageTableBaseProps) {
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ key: string; direction: SortDirection } | null>(
    defaultSort ?? null
  );
  const [scrollRegionElement, setScrollRegionElement] = useState<HTMLDivElement | null>(null);
  const [hasHorizontalOverflow, setHasHorizontalOverflow] = useState(false);

  const toggleRowExpansion = (rowKey: string) => {
    const newExpanded = new Set(expandedRows);
    if (newExpanded.has(rowKey)) {
      newExpanded.delete(rowKey);
    } else {
      newExpanded.add(rowKey);
    }
    setExpandedRows(newExpanded);
  };

  const getRowKey = (row: UsageTableRow, index: number) => {
    return (row.id as string) || (row.date as string) || `row-${index}`;
  };

  const columnByKey = useMemo(() => {
    const m = new Map<string, UsageTableColumn>();
    for (const c of columns) m.set(c.key, c);
    return m;
  }, [columns]);

  const toggleSort = (key: string): void => {
    if (!sortable) return;
    const col = columnByKey.get(key);
    if (col && col.sortable === false) return;
    setSort(prev => {
      if (!prev || prev.key !== key) return { key, direction: 'desc' };
      if (prev.direction === 'desc') return { key, direction: 'asc' };
      return null;
    });
  };

  const sortedData = useMemo(() => {
    if (!sortable || !sort) return data;
    const col = columnByKey.get(sort.key);
    if (!col) return data;
    const accessor = col.sortAccessor ?? ((row: UsageTableRow) => row[sort.key] as unknown);
    const dir = sort.direction === 'asc' ? 1 : -1;
    return [...data].sort((a, b) => {
      const av = accessor(a);
      const bv = accessor(b);
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') {
        return (av - bv) * dir;
      }
      return String(av).localeCompare(String(bv)) * dir;
    });
  }, [data, sortable, sort, columnByKey]);

  const hasExpandableRows = useMemo(() => sortedData.some(row => row.expandable), [sortedData]);

  useEffect(() => {
    const region = scrollRegionElement;
    if (!region) return;
    let frame: number | null = null;

    const measure = () => {
      frame = null;
      setHasHorizontalOverflow(region.scrollWidth > region.clientWidth + 1);
    };

    // Avoiding layout mutation inside a ResizeObserver callback prevents
    // "ResizeObserver loop completed with undelivered notifications" errors.
    const scheduleMeasure = () => {
      if (frame !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(measure);
      } else {
        measure();
      }
    };

    const cancelPendingMeasure = () => {
      if (frame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
      frame = null;
    };

    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', scheduleMeasure);
      return () => {
        window.removeEventListener('resize', scheduleMeasure);
        cancelPendingMeasure();
      };
    }
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(region);
    if (region.firstElementChild) observer.observe(region.firstElementChild);
    return () => {
      observer.disconnect();
      cancelPendingMeasure();
    };
  }, [scrollRegionElement, columns, sortedData, loading]);

  const renderSortIcon = (columnKey: string, columnSortable: boolean) => {
    if (!sortable || !columnSortable) return null;
    if (sort?.key !== columnKey) {
      return <ChevronsUpDown className="ml-1 inline h-3 w-3 opacity-40" />;
    }
    return sort.direction === 'asc' ? (
      <ChevronUp className="ml-1 inline h-3 w-3" />
    ) : (
      <ChevronDown className="ml-1 inline h-3 w-3" />
    );
  };

  return (
    <Card>
      <CardHeader>
        {headerContent}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle className="text-xl">{title}</CardTitle>
            {description && <p className="text-muted-foreground mt-1 text-sm">{description}</p>}
          </div>
          {headerActions}
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {hasHorizontalOverflow && (
          <p className="text-muted-foreground px-2 pt-2 text-xs sm:px-6">
            Scroll horizontally to see all columns.
          </p>
        )}
        <div
          ref={setScrollRegionElement}
          className="focus-visible:ring-brand-primary/60 overflow-x-auto rounded-b-lg focus-visible:ring-2 focus-visible:outline-none"
          role="region"
          aria-label={`${title} table`}
          tabIndex={0}
        >
          <table className="w-full">
            <thead>
              <tr className="bg-background border-muted border-b">
                {hasExpandableRows && (
                  <th className="text-muted-foreground w-12 px-2 py-3 text-left text-xs font-medium tracking-wider uppercase sm:px-6"></th>
                )}
                {columns.map(column => {
                  const columnSortable = sortable && column.sortable !== false;
                  return (
                    <th
                      key={column.key}
                      className={cn(
                        'text-muted-foreground px-2 py-3 text-xs font-medium tracking-wider uppercase sm:px-6',
                        column.align === 'right' ? 'text-right' : 'text-left'
                      )}
                      aria-sort={
                        !columnSortable || sort?.key !== column.key
                          ? undefined
                          : sort.direction === 'asc'
                            ? 'ascending'
                            : 'descending'
                      }
                    >
                      {columnSortable ? (
                        <button
                          type="button"
                          className="hover:text-foreground focus-visible:ring-ring cursor-pointer rounded tracking-wider uppercase select-none focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11"
                          onClick={() => toggleSort(column.key)}
                        >
                          {column.label}
                          {renderSortIcon(column.key, columnSortable)}
                        </button>
                      ) : (
                        column.label
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-muted divide-y rounded-b-lg">
              {sortedData.map((row, index) => {
                const rowKey = getRowKey(row, index);
                const isLastRow = index === sortedData.length - 1;
                const isExpanded = expandedRows.has(rowKey);

                return (
                  <React.Fragment key={rowKey}>
                    <tr
                      key={rowKey}
                      className={`hover:bg-background ${isLastRow && !isExpanded ? 'rounded-b-lg' : ''} ${
                        row.expandable ? 'cursor-pointer' : ''
                      }`}
                      onClick={row.expandable ? () => toggleRowExpansion(rowKey) : undefined}
                    >
                      {hasExpandableRows && (
                        <td className="px-2 py-3 sm:px-6 sm:py-4">
                          {row.expandable && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-6 w-6 p-0"
                              aria-label={isExpanded ? 'Collapse row' : 'Expand row'}
                            >
                              {isExpanded ? (
                                <ChevronDown className="h-4 w-4" />
                              ) : (
                                <ChevronRight className="h-4 w-4" />
                              )}
                            </Button>
                          )}
                        </td>
                      )}
                      {columns.map((column, colIndex) => {
                        const isFirstCol = colIndex === 0;
                        const isLastCol = colIndex === columns.length - 1;
                        const cellValue = row[column.key];
                        const renderedValue = column.render
                          ? column.render(cellValue, row)
                          : (cellValue as React.ReactNode);

                        return (
                          <td
                            key={column.key}
                            className={`text-muted-foreground px-2 py-3 text-xs whitespace-nowrap sm:px-6 sm:py-4 sm:text-sm ${
                              column.align === 'right' ? 'text-right' : 'text-left'
                            } ${
                              isLastRow && !isExpanded
                                ? isFirstCol && !hasExpandableRows
                                  ? 'rounded-bl-lg'
                                  : isLastCol
                                    ? 'rounded-br-lg'
                                    : ''
                                : ''
                            }`}
                          >
                            {renderedValue}
                          </td>
                        );
                      })}
                    </tr>
                    {row.expandable && isExpanded && row.expandedContent && (
                      <>
                        {row.expandedContent.map((expandedRow, expandedIndex) => {
                          const expandedRowKey = `${rowKey}-expanded-${expandedIndex}`;
                          const isLastExpandedRow =
                            expandedIndex === (row.expandedContent?.length || 0) - 1;
                          const isLastMainRow = index === sortedData.length - 1;

                          return (
                            <tr
                              key={expandedRowKey}
                              className={`bg-background/50 ${
                                isLastExpandedRow && isLastMainRow ? 'rounded-b-lg' : ''
                              }`}
                            >
                              {hasExpandableRows && <td></td>}
                              {columns.map((column, colIndex) => {
                                const isFirstCol = colIndex === 0;
                                const isLastCol = colIndex === columns.length - 1;
                                const cellValue = expandedRow[column.key];
                                const renderedValue = column.render
                                  ? column.render(cellValue, expandedRow)
                                  : (cellValue as React.ReactNode);

                                return (
                                  <td
                                    key={column.key}
                                    className={`text-muted-foreground px-2 py-3 text-xs whitespace-nowrap sm:px-6 sm:py-4 sm:text-sm ${
                                      column.align === 'right' ? 'text-right' : 'text-left'
                                    } ${isFirstCol ? 'pl-14' : ''} ${
                                      isLastExpandedRow && isLastMainRow
                                        ? isFirstCol && !hasExpandableRows
                                          ? 'rounded-bl-lg'
                                          : isLastCol
                                            ? 'rounded-br-lg'
                                            : ''
                                        : ''
                                    }`}
                                  >
                                    {renderedValue}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {loading ? (
          <div className="space-y-2 px-6 py-4" role="status" aria-label="Loading">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-8 w-full" />
            ))}
          </div>
        ) : (
          sortedData.length === 0 && (
            <div className="text-muted-foreground px-6 py-12 text-center">{emptyMessage}</div>
          )
        )}
      </CardContent>
    </Card>
  );
}
