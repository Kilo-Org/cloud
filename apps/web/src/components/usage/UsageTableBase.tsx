'use client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { ChevronDown, ChevronUp, ChevronsUpDown } from 'lucide-react';

export type SortDirection = 'asc' | 'desc';

export const DEFAULT_PAGE_SIZE = 100;

const ROW_CACHE_MIN_SIZE = 500;
const ROW_CACHE_TTL_MS = 5 * 60 * 1000;
const sortCollator = new Intl.Collator('en-US');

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
  /** Maximum number of rows rendered per page. */
  pageSize?: number;
  /** Optional content rendered below the table. */
  footer?: React.ReactNode;
};

type SortOrders = {
  asc: number[];
  desc: number[];
};

type FormattedRow = {
  index: number;
  row: UsageTableRow;
  cells: React.ReactNode[];
};

type CachedRow = {
  formatted: FormattedRow;
  lastAccessedAt: number;
};

type RowCache = {
  data: UsageTableRow[];
  columns: UsageTableColumn[];
  rows: Map<number, CachedRow>;
};

function normalizePageSize(pageSize: number | undefined): number {
  if (pageSize === undefined || !Number.isFinite(pageSize) || pageSize < 1) {
    return DEFAULT_PAGE_SIZE;
  }
  const normalized = Math.floor(pageSize);
  return normalized > 0 ? normalized : DEFAULT_PAGE_SIZE;
}

function getRowKey(row: UsageTableRow, index: number): string {
  return (row.id as string) || (row.date as string) || `row-${index}`;
}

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
  pageSize: pageSizeProp,
  footer,
}: UsageTableBaseProps) {
  const pageSize = normalizePageSize(pageSizeProp);
  const [sort, setSort] = useState<{ key: string; direction: SortDirection } | null>(
    defaultSort ?? null
  );
  const [pageState, setPageState] = useState<{ page: number; data: UsageTableRow[] }>({
    page: 0,
    data,
  });
  const scrollRegionRef = useRef<HTMLDivElement | null>(null);
  const [hasHorizontalOverflow, setHasHorizontalOverflow] = useState(false);
  const rowCacheRef = useRef<RowCache>({ data, columns, rows: new Map() });
  const frameRef = useRef<number | null>(null);

  const pageCount = Math.max(1, Math.ceil(data.length / pageSize));
  if (pageState.data !== data || pageState.page > pageCount - 1) {
    setPageState({
      page: pageState.data === data ? Math.min(pageState.page, pageCount - 1) : 0,
      data,
    });
  }
  const currentPage = pageState.data === data ? Math.min(pageState.page, pageCount - 1) : 0;

  const setPage = (page: number) => {
    setPageState({ page, data });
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
    setPageState({ page: 0, data });
    setSort(prev => {
      if (!prev || prev.key !== key) return { key, direction: 'desc' };
      if (prev.direction === 'desc') return { key, direction: 'asc' };
      return null;
    });
  };

  const activeSortKey = sortable && sort ? sort.key : null;

  const sortOrders = useMemo<SortOrders | null>(() => {
    if (!activeSortKey) return null;
    const col = columnByKey.get(activeSortKey);
    if (!col) return null;
    const accessor = col.sortAccessor ?? ((row: UsageTableRow) => row[activeSortKey] as unknown);
    const entries = data.map((row, index) => ({ index, value: accessor(row) }));

    const compareAscending = (
      a: { index: number; value: unknown },
      b: { index: number; value: unknown }
    ): number => {
      const av = a.value;
      const bv = b.value;
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') {
        return av - bv;
      }
      return sortCollator.compare(String(av), String(bv));
    };

    const compareDescending = (
      a: { index: number; value: unknown },
      b: { index: number; value: unknown }
    ): number => {
      const av = a.value;
      const bv = b.value;
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') {
        return bv - av;
      }
      return sortCollator.compare(String(bv), String(av));
    };

    const ascendingEntries = [...entries].sort(compareAscending);
    const descendingEntries = [...entries].sort(compareDescending);
    return {
      asc: ascendingEntries.map(entry => entry.index),
      desc: descendingEntries.map(entry => entry.index),
    };
  }, [data, activeSortKey, columnByKey]);

  const sortDirection = sort?.direction;

  const visibleIndices = useMemo(() => {
    const start = currentPage * pageSize;
    const end = start + pageSize;
    if (sortOrders) {
      return sortOrders[sortDirection === 'asc' ? 'asc' : 'desc'].slice(start, end);
    }
    const visibleEnd = Math.min(end, data.length);
    const indices: number[] = [];
    for (let index = start; index < visibleEnd; index += 1) {
      indices.push(index);
    }
    return indices;
  }, [data.length, sortOrders, sortDirection, currentPage, pageSize]);

  const formattedVisibleRows = useMemo(() => {
    const cache = rowCacheRef.current;
    const cacheMatches = cache.data === data && cache.columns === columns;
    const now = Date.now();
    const formattedRows: FormattedRow[] = [];
    for (const index of visibleIndices) {
      const existing = cacheMatches ? cache.rows.get(index) : undefined;
      if (existing && now - existing.lastAccessedAt <= ROW_CACHE_TTL_MS) {
        formattedRows.push(existing.formatted);
        continue;
      }
      const row = data[index];
      const cells = columns.map(column =>
        column.render ? column.render(row[column.key], row) : (row[column.key] as React.ReactNode)
      );
      formattedRows.push({ index, row, cells });
    }
    return formattedRows;
  }, [visibleIndices, data, columns]);

  useEffect(() => {
    const cache = rowCacheRef.current;
    const now = Date.now();
    if (cache.data !== data || cache.columns !== columns) {
      cache.data = data;
      cache.columns = columns;
      cache.rows.clear();
    }
    for (const formatted of formattedVisibleRows) {
      cache.rows.delete(formatted.index);
      cache.rows.set(formatted.index, { formatted, lastAccessedAt: now });
    }
    for (const [index, entry] of cache.rows) {
      if (now - entry.lastAccessedAt > ROW_CACHE_TTL_MS) {
        cache.rows.delete(index);
      }
    }
    const maxEntries = Math.max(pageSize, ROW_CACHE_MIN_SIZE);
    while (cache.rows.size > maxEntries) {
      const oldest = cache.rows.keys().next().value;
      if (oldest === undefined) break;
      cache.rows.delete(oldest);
    }
  }, [formattedVisibleRows, data, columns, pageSize]);

  const measure = useCallback(() => {
    const region = scrollRegionRef.current;
    if (!region) return;
    setHasHorizontalOverflow(region.scrollWidth > region.clientWidth + 1);
  }, []);

  const runScheduledMeasure = useCallback(() => {
    frameRef.current = null;
    measure();
  }, [measure]);

  const scheduleMeasure = useCallback(() => {
    if (frameRef.current !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      frameRef.current = requestAnimationFrame(runScheduledMeasure);
    } else {
      measure();
    }
  }, [measure, runScheduledMeasure]);

  const cancelPendingMeasure = useCallback(() => {
    if (frameRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frameRef.current);
    }
    frameRef.current = null;
  }, []);

  useEffect(() => {
    const region = scrollRegionRef.current;
    if (!region) return;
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
  }, [scheduleMeasure, cancelPendingMeasure]);

  useEffect(() => {
    scheduleMeasure();
  }, [columns, formattedVisibleRows, loading, scheduleMeasure]);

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

  const tbody = useMemo(
    () => (
      <tbody className="divide-muted divide-y rounded-b-lg">
        {formattedVisibleRows.map((formatted, visiblePosition) => {
          const { index, row, cells } = formatted;
          const rowKey = getRowKey(row, index);
          const isLastRow = visiblePosition === formattedVisibleRows.length - 1;

          return (
            <tr key={rowKey} className={`hover:bg-background ${isLastRow ? 'rounded-b-lg' : ''}`}>
              {columns.map((column, colIndex) => {
                const isFirstCol = colIndex === 0;
                const isLastCol = colIndex === columns.length - 1;

                return (
                  <td
                    key={column.key}
                    className={`text-muted-foreground px-2 py-3 text-xs whitespace-nowrap sm:px-6 sm:py-4 sm:text-sm ${
                      column.align === 'right' ? 'text-right' : 'text-left'
                    } ${
                      isLastRow
                        ? isFirstCol
                          ? 'rounded-bl-lg'
                          : isLastCol
                            ? 'rounded-br-lg'
                            : ''
                        : ''
                    }`}
                  >
                    {cells[colIndex]}
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    ),
    [formattedVisibleRows, columns]
  );

  const showPagination = !loading && data.length > pageSize;
  const rangeStart = currentPage * pageSize + 1;
  const rangeEnd = Math.min((currentPage + 1) * pageSize, data.length);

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
          ref={scrollRegionRef}
          className="focus-visible:ring-brand-primary/60 overflow-x-auto rounded-b-lg focus-visible:ring-2 focus-visible:outline-none"
          role="region"
          aria-label={`${title} table`}
          tabIndex={0}
        >
          <table className="w-full">
            <thead>
              <tr className="bg-background border-muted border-b">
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
            {tbody}
          </table>
        </div>

        {showPagination && (
          <div className="flex flex-wrap items-center justify-end gap-3 px-6 py-4">
            <span className="text-muted-foreground text-sm">
              Showing {rangeStart}-{rangeEnd} of {data.length}
            </span>
            <span className="text-muted-foreground text-sm">
              Page {currentPage + 1} of {pageCount}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={currentPage === 0}
              onClick={() => setPage(currentPage - 1)}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={currentPage >= pageCount - 1}
              onClick={() => setPage(currentPage + 1)}
            >
              Next
            </Button>
          </div>
        )}

        {loading ? (
          <div className="space-y-2 px-6 py-4" role="status" aria-label="Loading">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-8 w-full" />
            ))}
          </div>
        ) : (
          data.length === 0 && (
            <div className="text-muted-foreground px-6 py-12 text-center">{emptyMessage}</div>
          )
        )}
        {footer}
      </CardContent>
    </Card>
  );
}
