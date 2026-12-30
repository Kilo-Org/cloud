import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { LockableContainer } from '@/components/organizations/LockableContainer';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Info, TriangleAlert } from 'lucide-react';
import type {
  ModelRow,
  ModelRoutePolicy,
} from '@/components/organizations/providers-and-models/providersAndModels.types';
import {
  DataPrivacyCells,
  ListPrivacyDescription,
  PolicyExplanation,
  ProviderPolicyTags,
  RouteRequirements,
  ZDR_DESCRIPTION,
} from '@/components/organizations/providers-and-models/PolicyPills';
import { ModelFamilyIcon } from '@/components/organizations/providers-and-models/ModelFamilyIcon';
import { PendingModelNotice } from '@/components/organizations/providers-and-models/PendingModelNotice';
import { ORGANIZATION_DATA_REGION_NAMES } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { OrganizationDataRegionSchema } from '@kilocode/db/schema-types';
import { InferenceRegionFlags } from './InferenceRegionFlags';
import {
  accessListCardClassNames,
  accessListClassName,
  accessListHeaderClassName,
  AccessListToolbar,
  useListTopOnFilterChange,
} from './AccessListToolbar';
import { ProviderFilters } from './ProviderFilters';
import type { PolicyFilters } from './policyFilters';

export const MODELS_TABLE_VIEWPORT_HEIGHT = 560;
/** Matches the `h-12` minimum height of `TableRow`; rows with extra content can be taller. */
export const MODELS_TABLE_ROW_HEIGHT = 48;
export const MODELS_TABLE_OVERSCAN_ROWS = 8;
export const MODELS_TABLE_ROW_HEIGHT_CACHE_MAX_ENTRIES = 1024;
export const MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS = 5 * 60 * 1000;

export type ModelsTableRowHeightCacheEntry = {
  height: number;
  measuredAt: number;
};

export type ModelsTableRowHeightCache = Map<string, ModelsTableRowHeightCacheEntry>;

export type ModelsTableLayout = {
  start: number;
  end: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  totalHeight: number;
};

function normalizeRowHeight(height: number) {
  if (!Number.isFinite(height) || height <= 0) return MODELS_TABLE_ROW_HEIGHT;
  return height;
}

const MODELS_TABLE_LAYOUT_SCRATCH_MAX_ROWS = 16_384;
let layoutOffsetsScratch: number[] = [];
let layoutOffsetsScratchInUse = false;

function fillModelsTableRowOffsets(rowHeights: readonly number[], offsets: number[]) {
  const count = rowHeights.length;
  offsets[0] = 0;
  for (let index = 0; index < count; index += 1) {
    offsets[index + 1] = offsets[index] + normalizeRowHeight(rowHeights[index]);
  }
}

function buildModelsTableRowOffsets(rowHeights: readonly number[]): number[] {
  const offsets = new Array<number>(rowHeights.length + 1);
  fillModelsTableRowOffsets(rowHeights, offsets);
  return offsets;
}

function computeModelsTableLayoutFromOffsets(
  offsets: ArrayLike<number>,
  count: number,
  scrollTop: number,
  viewportHeight = MODELS_TABLE_VIEWPORT_HEIGHT,
  overscanRows = MODELS_TABLE_OVERSCAN_ROWS
): ModelsTableLayout {
  if (count <= 0) {
    return { start: 0, end: 0, topSpacerHeight: 0, bottomSpacerHeight: 0, totalHeight: 0 };
  }
  const totalHeight = offsets[count];
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const viewportBottom = clampedScrollTop + viewportHeight;

  // First row whose bottom edge passes the viewport top.
  let low = 1;
  let high = count + 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle] > clampedScrollTop) high = middle;
    else low = middle + 1;
  }
  const firstVisibleRow = low - 1;

  // Number of rows whose top edge is above the viewport bottom.
  low = 0;
  high = count;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle] >= viewportBottom) high = middle;
    else low = middle + 1;
  }
  const lastVisibleRow = low;

  const start = Math.max(0, firstVisibleRow - overscanRows);
  const end = Math.min(count, Math.max(lastVisibleRow, start + 1) + overscanRows);
  const topSpacerHeight = start < end ? offsets[start] : 0;
  const prefixToEnd = end > 0 ? offsets[end] : 0;
  return {
    start,
    end,
    topSpacerHeight,
    bottomSpacerHeight: totalHeight - prefixToEnd,
    totalHeight,
  };
}

export function computeModelsTableLayout(
  rowHeights: readonly number[],
  scrollTop: number,
  viewportHeight = MODELS_TABLE_VIEWPORT_HEIGHT,
  overscanRows = MODELS_TABLE_OVERSCAN_ROWS
): ModelsTableLayout {
  const count = rowHeights.length;
  if (count <= MODELS_TABLE_LAYOUT_SCRATCH_MAX_ROWS && !layoutOffsetsScratchInUse) {
    if (layoutOffsetsScratch.length < count + 1) {
      layoutOffsetsScratch = new Array<number>(count + 1);
    }
    layoutOffsetsScratchInUse = true;
    const offsets = layoutOffsetsScratch;
    offsets[0] = 0;
    for (let index = 0; index < count; index += 1) {
      offsets[index + 1] = offsets[index] + normalizeRowHeight(rowHeights[index]);
    }
    layoutOffsetsScratchInUse = false;
    return computeModelsTableLayoutFromOffsets(
      offsets,
      count,
      scrollTop,
      viewportHeight,
      overscanRows
    );
  }
  const offsets = new Array<number>(count + 1);
  fillModelsTableRowOffsets(rowHeights, offsets);
  return computeModelsTableLayoutFromOffsets(
    offsets,
    count,
    scrollTop,
    viewportHeight,
    overscanRows
  );
}

export function pruneModelsTableRowHeightCache(
  cache: ModelsTableRowHeightCache,
  now: number,
  maxEntries = MODELS_TABLE_ROW_HEIGHT_CACHE_MAX_ENTRIES,
  ttlMs = MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS
) {
  let changed = false;
  for (const [modelId, entry] of cache) {
    if (now - entry.measuredAt > ttlMs) {
      cache.delete(modelId);
      changed = true;
    }
  }
  while (cache.size > maxEntries) {
    const oldestModelId = cache.keys().next().value;
    if (oldestModelId === undefined) break;
    cache.delete(oldestModelId);
    changed = true;
  }
  return changed;
}

export function updateModelsTableRowHeights(
  cache: ModelsTableRowHeightCache,
  measurements: Iterable<readonly [string, number]>,
  now: number,
  maxEntries = MODELS_TABLE_ROW_HEIGHT_CACHE_MAX_ENTRIES,
  ttlMs = MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS
) {
  let changed = pruneModelsTableRowHeightCache(cache, now, maxEntries, ttlMs);
  for (const [modelId, height] of measurements) {
    if (!Number.isFinite(height) || height <= 0) continue;
    const normalizedHeight = Math.max(MODELS_TABLE_ROW_HEIGHT, Math.round(height * 100) / 100);
    const previous = cache.get(modelId);
    cache.delete(modelId);
    cache.set(modelId, { height: normalizedHeight, measuredAt: now });
    if (previous?.height !== normalizedHeight) changed = true;
  }
  if (cache.size > maxEntries) {
    changed = pruneModelsTableRowHeightCache(cache, now, maxEntries, ttlMs) || changed;
  }
  return changed;
}

function readRenderedRowHeight(element: Element): number | null {
  if (typeof element.getBoundingClientRect !== 'function') return null;
  const height = element.getBoundingClientRect()?.height;
  if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return null;
  return height;
}

function ProviderGrants({ names }: { names: readonly string[] }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 align-bottom">
      <span className="truncate" title={names[0]}>
        {names[0]}
      </span>
      {names.length > 1 && (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              tabIndex={0}
              role="img"
              aria-label={`+${names.length - 1}: also granted by ${names.slice(1).join(', ')}`}
              className="text-muted-foreground focus-visible:ring-ring shrink-0 cursor-help rounded-xs focus-visible:ring-2"
            >
              +{names.length - 1}
            </span>
          </TooltipTrigger>
          {/* Above the group policy drawer. */}
          <TooltipContent className="z-[90] max-w-xs">{names.join(', ')}</TooltipContent>
        </Tooltip>
      )}
    </span>
  );
}

const ModelTableRow = memo(function ModelTableRow({
  row,
  rowIndex,
  checkboxId,
  checked,
  canEdit,
  isSaving,
  showEnabledProviders,
  showOpenRouterRequired,
  showRegions,
  hasRoutePolicyColumn,
  hasProviderGrantsColumn,
  showDetails,
  routePolicy,
  providerGrants,
  isPendingAutoEnable,
  enabledProviderCount,
  onToggleModelAllowed,
  onOpenModelDetails,
}: {
  row: ModelRow;
  rowIndex: number;
  checkboxId: string;
  checked: boolean;
  canEdit: boolean;
  isSaving: boolean;
  showEnabledProviders: boolean;
  showOpenRouterRequired: boolean;
  showRegions: boolean;
  hasRoutePolicyColumn: boolean;
  hasProviderGrantsColumn: boolean;
  showDetails: boolean;
  routePolicy: ModelRoutePolicy | undefined;
  providerGrants: readonly string[] | undefined;
  isPendingAutoEnable: boolean;
  enabledProviderCount: number;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
  onOpenModelDetails: (modelId: string) => void;
}) {
  const providerCount = row.providerSlugs.length;
  const noEnabledProviders = showEnabledProviders && checked && enabledProviderCount === 0;
  return (
    <TableRow data-model-id={row.modelId} aria-rowindex={rowIndex + 2}>
      <TableCell className="pl-4">
        <Checkbox
          id={checkboxId}
          className="block"
          checked={checked}
          disabled={!canEdit || isSaving}
          onCheckedChange={nextChecked => {
            onToggleModelAllowed(row.modelId, Boolean(nextChecked));
          }}
        />
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <label
            htmlFor={checkboxId}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2"
          >
            <ModelFamilyIcon modelId={row.modelId} />
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium">{row.modelName}</span>
              <span className="text-muted-foreground block truncate text-xs">{row.modelId}</span>
            </span>
          </label>
          {showEnabledProviders && (
            <RouteRequirements
              openRouter={showOpenRouterRequired && routePolicy?.openRouterRequired}
              byok={routePolicy?.byokRequired}
              byokDescription={routePolicy?.byokDescription}
            />
          )}
        </div>
        <div className="text-muted-foreground text-xs @2xl:hidden">
          {providerCount} {providerCount === 1 ? 'provider' : 'providers'}
          {showEnabledProviders && checked && (
            <span className={noEnabledProviders ? 'text-status-warning' : ''}>
              {' '}
              •{' '}
              {noEnabledProviders && (
                <TriangleAlert aria-hidden="true" className="inline size-3.5 align-text-bottom" />
              )}{' '}
              {enabledProviderCount} enabled
              {noEnabledProviders && (
                <span className="sr-only">: no enabled provider offers this model</span>
              )}
            </span>
          )}
          {providerGrants && (
            <>
              {' '}
              • Granted by <ProviderGrants names={providerGrants} />
            </>
          )}
        </div>
        {routePolicy && (
          <div className="mt-1 flex flex-wrap gap-1 @2xl:hidden">
            <ProviderPolicyTags provider={routePolicy} />
            {showRegions && routePolicy.inferenceRegions.length > 0 && (
              <InferenceRegionFlags regions={routePolicy.inferenceRegions} />
            )}
          </div>
        )}
        {isPendingAutoEnable && (
          <PendingModelNotice
            isSaving={isSaving}
            onKeepDisabled={canEdit ? () => onToggleModelAllowed(row.modelId, false) : undefined}
          />
        )}
      </TableCell>
      {hasRoutePolicyColumn && (
        <>
          <DataPrivacyCells
            policy={routePolicy ?? { noTraining: false, zdr: false }}
            className="hidden @2xl:table-cell"
          />
          {showRegions && (
            <TableCell className="hidden text-center @2xl:table-cell">
              <InferenceRegionFlags regions={routePolicy?.inferenceRegions ?? []} />
            </TableCell>
          )}
        </>
      )}
      <TableCell className="hidden text-right tabular-nums @2xl:table-cell">
        {providerCount}
      </TableCell>
      {showEnabledProviders && (
        <TableCell className="hidden text-right tabular-nums @2xl:table-cell">
          {noEnabledProviders ? (
            <span
              className="text-status-warning inline-flex items-center gap-1"
              title="No enabled provider offers this model"
            >
              <TriangleAlert aria-hidden="true" className="size-4" />0
              <span className="sr-only">: no enabled provider offers this model</span>
            </span>
          ) : checked ? (
            enabledProviderCount
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </TableCell>
      )}
      {hasProviderGrantsColumn && (
        <TableCell className="hidden truncate pl-6 @2xl:table-cell">
          {providerGrants ? (
            <ProviderGrants names={providerGrants} />
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </TableCell>
      )}
      {showDetails && (
        <TableCell className="max-md:px-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 max-md:size-11"
            aria-label={`View details for ${row.modelName}`}
            onClick={() => onOpenModelDetails(row.modelId)}
          >
            <Info className="size-4" />
          </Button>
        </TableCell>
      )}
    </TableRow>
  );
});

const ModelsTableWindow = memo(function ModelsTableWindow({
  id,
  filteredModelRows,
  allowedModelIds,
  pendingAutoEnable,
  enabledProviderSlugs,
  routePolicyByModelId,
  providerGrantsByModelId,
  showEnabledProviders,
  showOpenRouterRequired,
  showRegions,
  showDetails,
  canEdit,
  isSaving,
  filterKey,
  cacheKey,
  onToggleModelAllowed,
  onOpenModelDetails,
}: {
  id: string;
  filteredModelRows: ReadonlyArray<ModelRow>;
  allowedModelIds: ReadonlySet<string>;
  pendingAutoEnable?: ReadonlySet<string>;
  enabledProviderSlugs: ReadonlySet<string>;
  routePolicyByModelId?: ReadonlyMap<string, ModelRoutePolicy>;
  providerGrantsByModelId?: ReadonlyMap<string, readonly string[]>;
  showEnabledProviders: boolean;
  showOpenRouterRequired: boolean;
  showRegions: boolean;
  showDetails: boolean;
  canEdit: boolean;
  isSaving: boolean;
  filterKey: string;
  cacheKey: string;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
  onOpenModelDetails: (modelId: string) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const heightCacheRef = useRef<{
    key: string;
    entries: ModelsTableRowHeightCache;
  }>({ key: '', entries: new Map() });
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedRowsRef = useRef(new Set<Element>());
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(MODELS_TABLE_VIEWPORT_HEIGHT);
  const [rowHeightVersion, setRowHeightVersion] = useState(0);

  if (heightCacheRef.current.key !== cacheKey) {
    // Row heights depend on the rendered columns/content, so re-measure them when
    // layout-affecting props change. Keep the current scroll offset: only filterKey
    // resets scrolling, and resetting the scroll offset during render without syncing
    // the scroll container would leave the viewport over the bottom spacer.
    heightCacheRef.current = { key: cacheKey, entries: new Map() };
  }

  const rowHeights = useMemo(() => {
    const entries = heightCacheRef.current.entries;
    const now = Date.now();
    return filteredModelRows.map(row => {
      const entry = entries.get(row.modelId);
      if (!entry || now - entry.measuredAt > MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS) {
        return MODELS_TABLE_ROW_HEIGHT;
      }
      return entry.height;
    });
  }, [filteredModelRows, cacheKey, rowHeightVersion]);

  const rowOffsets = useMemo(() => buildModelsTableRowOffsets(rowHeights), [rowHeights]);

  const layout = useMemo(
    () =>
      computeModelsTableLayoutFromOffsets(
        rowOffsets,
        rowOffsets.length - 1,
        scrollTop,
        viewportHeight
      ),
    [rowOffsets, scrollTop, viewportHeight]
  );

  useListTopOnFilterChange(listRef, filterKey);

  useLayoutEffect(() => {
    const element = listRef.current;
    if (!element) return;
    let frame: number | null = null;
    const syncViewport = () => {
      frame = null;
      const nextScrollTop = Math.max(0, -element.getBoundingClientRect().top);
      const nextViewportHeight = window.innerHeight;
      setScrollTop(current => (current === nextScrollTop ? current : nextScrollTop));
      setViewportHeight(current => (current === nextViewportHeight ? current : nextViewportHeight));
    };
    const scheduleViewportSync = () => {
      if (frame !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(syncViewport);
      } else {
        syncViewport();
      }
    };
    syncViewport();
    // Capturing also receives the scroll events of the drawer, which do not bubble.
    window.addEventListener('scroll', scheduleViewportSync, { capture: true, passive: true });
    window.addEventListener('resize', scheduleViewportSync);
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
      frame = null;
      window.removeEventListener('scroll', scheduleViewportSync, { capture: true });
      window.removeEventListener('resize', scheduleViewportSync);
    };
    // A filter change can scroll the list, so measure it again before painting.
  }, [filterKey]);

  const measureRowsRef = useRef<(elements: Iterable<Element>) => void>(() => {});
  measureRowsRef.current = (elements: Iterable<Element>) => {
    const cache = heightCacheRef.current.entries;
    const collectMeasurements = (source: Iterable<Element>, onlyMissing: boolean) => {
      const measurements: Array<readonly [string, number]> = [];
      for (const element of source) {
        const modelId = element.getAttribute('data-model-id');
        if (!modelId || (onlyMissing && cache.has(modelId))) continue;
        const height = readRenderedRowHeight(element);
        if (height !== null) measurements.push([modelId, height]);
      }
      return measurements;
    };
    const measurements = collectMeasurements(elements, false);
    let changed = updateModelsTableRowHeights(cache, measurements, Date.now());
    if (changed) {
      // Pruning can drop cached heights for rows that are still mounted. Re-measure
      // them now because their size did not change, so ResizeObserver will not notify.
      const renderedRows = listRef.current?.querySelectorAll('tbody tr[data-model-id]');
      if (renderedRows) {
        const remeasurements = collectMeasurements(renderedRows, true);
        if (remeasurements.length > 0) {
          changed = updateModelsTableRowHeights(cache, remeasurements, Date.now()) || changed;
        }
      }
    }
    if (changed) setRowHeightVersion(version => version + 1);
  };

  const syncObservedRowsRef = useRef<(rows: Element[], measureNewRows: boolean) => void>(() => {});
  syncObservedRowsRef.current = (rows: Element[], measureNewRows: boolean) => {
    const currentRows = new Set(rows);
    const observer = observerRef.current;
    for (const previous of observedRowsRef.current) {
      if (currentRows.has(previous)) continue;
      observer?.unobserve(previous);
      observedRowsRef.current.delete(previous);
    }
    for (const row of rows) {
      if (observedRowsRef.current.has(row)) continue;
      observedRowsRef.current.add(row);
      observer?.observe(row);
    }
    if (!observer && measureNewRows && rows.length > 0) {
      measureRowsRef.current(rows);
    }
  };

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      measureRowsRef.current(entries.map(entry => entry.target));
    });
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      observerRef.current = null;
      observedRowsRef.current.clear();
    };
  }, []);

  useLayoutEffect(() => {
    const rows = Array.from(listRef.current?.querySelectorAll('tbody tr[data-model-id]') ?? []);
    measureRowsRef.current(rows);
    syncObservedRowsRef.current(rows, false);
  }, [filteredModelRows, cacheKey]);

  useLayoutEffect(() => {
    const rows = Array.from(listRef.current?.querySelectorAll('tbody tr[data-model-id]') ?? []);
    syncObservedRowsRef.current(rows, true);
  }, [layout.start, layout.end, filteredModelRows, cacheKey]);

  return (
    <div ref={listRef} className={accessListClassName}>
      <Table
        aria-label="Models"
        aria-rowcount={filteredModelRows.length + 1}
        className="table-fixed [&_td]:py-1"
      >
        <TableHeader className={accessListHeaderClassName}>
          <TableRow>
            <TableHead scope="col" className="w-11 pl-4">
              <span className="sr-only">Allowed</span>
            </TableHead>
            <TableHead scope="col">Model</TableHead>
            {routePolicyByModelId && (
              <>
                <TableHead scope="col" className="hidden w-28 text-center @2xl:table-cell">
                  No training
                </TableHead>
                <TableHead
                  scope="col"
                  className="hidden w-28 text-center @2xl:table-cell"
                  title={ZDR_DESCRIPTION}
                >
                  ZDR
                </TableHead>
                {showRegions && (
                  <TableHead scope="col" className="hidden w-32 text-center @2xl:table-cell">
                    Regions
                  </TableHead>
                )}
              </>
            )}
            <TableHead scope="col" className="hidden w-24 text-right @2xl:table-cell">
              Providers
            </TableHead>
            {showEnabledProviders && (
              <TableHead scope="col" className="hidden w-24 text-right @2xl:table-cell">
                Enabled
              </TableHead>
            )}
            {providerGrantsByModelId && (
              <TableHead scope="col" className="hidden w-48 pl-6 @2xl:table-cell">
                Granted by provider
              </TableHead>
            )}
            {showDetails && (
              <TableHead scope="col" className="w-14">
                <span className="sr-only">Details</span>
              </TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {/* No colSpan on the spacers: the fixed layout would reserve width for hidden columns. */}
          {layout.topSpacerHeight > 0 && (
            <TableRow
              aria-hidden="true"
              className="h-auto border-b-0 hover:bg-transparent"
              style={{ height: layout.topSpacerHeight, borderBottomWidth: 0 }}
            >
              <TableCell className="p-0" style={{ height: layout.topSpacerHeight, padding: 0 }} />
            </TableRow>
          )}
          {filteredModelRows.slice(layout.start, layout.end).map((row, offset) => {
            const rowIndex = layout.start + offset;
            const checkboxId = `${id}-${row.modelId}`;
            const checked = allowedModelIds.has(row.modelId);
            let enabledProviderCount = 0;
            if (showEnabledProviders) {
              for (const slug of row.providerSlugs) {
                if (enabledProviderSlugs.has(slug)) enabledProviderCount += 1;
              }
            }
            return (
              <ModelTableRow
                key={row.modelId}
                row={row}
                rowIndex={rowIndex}
                checkboxId={checkboxId}
                checked={checked}
                canEdit={canEdit}
                isSaving={isSaving}
                showEnabledProviders={showEnabledProviders}
                showOpenRouterRequired={showOpenRouterRequired}
                showRegions={showRegions}
                hasRoutePolicyColumn={Boolean(routePolicyByModelId)}
                hasProviderGrantsColumn={Boolean(providerGrantsByModelId)}
                showDetails={showDetails}
                routePolicy={routePolicyByModelId?.get(row.modelId)}
                providerGrants={providerGrantsByModelId?.get(row.modelId)}
                isPendingAutoEnable={Boolean(pendingAutoEnable?.has(row.modelId))}
                enabledProviderCount={enabledProviderCount}
                onToggleModelAllowed={onToggleModelAllowed}
                onOpenModelDetails={onOpenModelDetails}
              />
            );
          })}
          {layout.bottomSpacerHeight > 0 && (
            <TableRow
              aria-hidden="true"
              className="h-auto border-b-0 hover:bg-transparent"
              style={{ height: layout.bottomSpacerHeight, borderBottomWidth: 0 }}
            >
              <TableCell
                className="p-0"
                style={{ height: layout.bottomSpacerHeight, padding: 0 }}
              />
            </TableRow>
          )}
        </TableBody>
      </Table>
      {filteredModelRows.length === 0 && (
        <p className="text-muted-foreground p-3 text-center text-sm">No matching models</p>
      )}
    </div>
  );
});

export function ModelsTab({
  isLoading,
  canEdit,
  isSaving = false,
  search,
  enabledOnly,
  onSearchChange,
  onEnabledOnlyChange,
  filters,
  onFiltersChange,
  allowedModelIds,
  pendingAutoEnable,
  enabledProviderSlugs,
  filteredModelRows,
  routePolicyByModelId,
  providerGrantsByModelId,
  showOpenRouterRequired = false,
  showRegions = false,
  onToggleModelAllowed,
  onSetModelsAllowed,
  onOpenModelDetails,
  scope = 'organization',
  showDetails = true,
  newModelsDisabledByDefault,
}: {
  isLoading: boolean;
  canEdit: boolean;
  isSaving?: boolean;
  search: string;
  enabledOnly: boolean;
  onSearchChange: (value: string) => void;
  onEnabledOnlyChange: (value: boolean) => void;
  /** Omit with `routePolicyByModelId`, which the filters depend on. */
  filters?: PolicyFilters;
  onFiltersChange?: (value: PolicyFilters) => void;
  allowedModelIds: ReadonlySet<string>;
  pendingAutoEnable?: ReadonlySet<string>;
  enabledProviderSlugs: ReadonlySet<string>;
  filteredModelRows: ReadonlyArray<ModelRow>;
  /** Models with an enabled provider. Omit to hide the privacy columns. */
  routePolicyByModelId?: ReadonlyMap<string, ModelRoutePolicy>;
  /** Names of the enabled providers that grant each model on their own. Omit to hide the column. */
  providerGrantsByModelId?: ReadonlyMap<string, readonly string[]>;
  showOpenRouterRequired?: boolean;
  /** Show the regions in `routePolicyByModelId`, for organizations that can set an inference region. */
  showRegions?: boolean;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
  onSetModelsAllowed: (modelIds: string[], nextAllowed: boolean) => void;
  onOpenModelDetails: (modelId: string) => void;
  scope?: 'organization' | 'group';
  showDetails?: boolean;
  newModelsDisabledByDefault: boolean;
}) {
  const id = useId();
  const showEnabledProviders = scope === 'organization';

  // "Show enabled only" also lists models granted by a provider, which are enabled already.
  const { modelsToEnable, modelsToDisable } = useMemo(() => {
    const toEnable: string[] = [];
    const toDisable: string[] = [];
    for (const row of filteredModelRows) {
      const allowed = allowedModelIds.has(row.modelId);
      if (!enabledOnly && !allowed) toEnable.push(row.modelId);
      if (allowed || pendingAutoEnable?.has(row.modelId)) toDisable.push(row.modelId);
    }
    return { modelsToEnable: toEnable, modelsToDisable: toDisable };
  }, [filteredModelRows, enabledOnly, allowedModelIds, pendingAutoEnable]);

  const excludedRegion = OrganizationDataRegionSchema.options.find(
    region => filters?.region === `not-${region}`
  );

  const onlyProviderGrantedCount = useMemo(() => {
    if (!providerGrantsByModelId) return 0;
    let count = 0;
    for (const modelId of providerGrantsByModelId.keys()) {
      if (!allowedModelIds.has(modelId)) count += 1;
    }
    return count;
  }, [providerGrantsByModelId, allowedModelIds]);

  const filterKey = [
    search,
    enabledOnly ? '1' : '0',
    filters?.noTraining ?? '',
    filters?.zdr ?? '',
    filters?.requirement ?? '',
    filters?.region ?? '',
  ].join('\0');

  const cacheKey = [
    filterKey,
    scope,
    showEnabledProviders ? '1' : '0',
    showRegions ? '1' : '0',
    showDetails ? '1' : '0',
    showOpenRouterRequired ? '1' : '0',
    routePolicyByModelId ? '1' : '0',
    providerGrantsByModelId ? '1' : '0',
  ].join('|');

  return (
    <div className="flex flex-col gap-y-4">
      <div className="text-muted-foreground space-y-1 text-sm">
        <p>
          {scope === 'organization'
            ? 'Choose which models organization members can use.'
            : 'An enabled model can use any provider, including providers the organization disabled.'}
        </p>
        {!isLoading && !canEdit && (
          <p>Only organization owners and admins can change model access.</p>
        )}
        {routePolicyByModelId && (
          <PolicyExplanation>
            {scope === 'organization' && (
              <p>
                {newModelsDisabledByDefault
                  ? 'New models stay disabled until an admin enables them. This is set in Advanced policies.'
                  : 'New models from enabled providers are enabled automatically.'}{' '}
                Group policies can also give their members access to other models and providers.
              </p>
            )}
            <ListPrivacyDescription list="models" />
            {showRegions && (
              <p>
                <strong className="text-foreground font-medium">Regions:</strong> where at least one
                enabled provider can process requests paid with Kilo credits. A dash means none is
                reported. The inference region setting does not apply to requests with your own API
                key.
              </p>
            )}
          </PolicyExplanation>
        )}
      </div>

      {isLoading ? (
        <div className="text-muted-foreground flex h-40 items-center justify-center text-sm">
          Loading models...
        </div>
      ) : (
        <LockableContainer>
          <div className={cn('@container rounded-lg border', accessListCardClassNames[scope])}>
            <div className="bg-muted/50 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
              <div className="text-sm font-medium">Models</div>
              <div className="text-muted-foreground text-xs">
                {allowedModelIds.size} enabled •{' '}
                {onlyProviderGrantedCount > 0 &&
                  `${onlyProviderGrantedCount} more granted by providers • `}
                {filteredModelRows.length} shown
              </div>
            </div>

            <AccessListToolbar
              search={search}
              onSearchChange={onSearchChange}
              label="Search models"
            >
              <label className="flex shrink-0 items-center gap-2 text-sm">
                <Checkbox checked={enabledOnly} onCheckedChange={onEnabledOnlyChange} />
                Show enabled only
              </label>
              <div className="flex flex-wrap gap-2 max-sm:w-full max-sm:*:flex-1 max-sm:*:px-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canEdit || isSaving || modelsToEnable.length === 0}
                  onClick={() => onSetModelsAllowed(modelsToEnable, true)}
                >
                  Enable all shown ({modelsToEnable.length})
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canEdit || isSaving || modelsToDisable.length === 0}
                  onClick={() => onSetModelsAllowed(modelsToDisable, false)}
                >
                  Disable all shown ({modelsToDisable.length})
                </Button>
              </div>
            </AccessListToolbar>
            <div className="border-b px-4 pb-3">
              {filters && onFiltersChange && (
                <div className="pt-3">
                  <ProviderFilters
                    filters={filters}
                    onFiltersChange={onFiltersChange}
                    showOpenRouter={showOpenRouterRequired}
                    showRegions={showRegions}
                  />
                  {showRegions && excludedRegion && (
                    <p className="text-muted-foreground mt-2 text-xs">
                      If you set the inference region to{' '}
                      {ORGANIZATION_DATA_REGION_NAMES[excludedRegion]}, requests to these models
                      paid with Kilo credits are blocked automatically. You do not need to disable
                      them here.
                    </p>
                  )}
                </div>
              )}
            </div>
            <ModelsTableWindow
              id={id}
              filteredModelRows={filteredModelRows}
              allowedModelIds={allowedModelIds}
              pendingAutoEnable={pendingAutoEnable}
              enabledProviderSlugs={enabledProviderSlugs}
              routePolicyByModelId={routePolicyByModelId}
              providerGrantsByModelId={providerGrantsByModelId}
              showEnabledProviders={showEnabledProviders}
              showOpenRouterRequired={showOpenRouterRequired}
              showRegions={showRegions}
              showDetails={showDetails}
              canEdit={canEdit}
              isSaving={isSaving}
              filterKey={filterKey}
              cacheKey={cacheKey}
              onToggleModelAllowed={onToggleModelAllowed}
              onOpenModelDetails={onOpenModelDetails}
            />
          </div>
        </LockableContainer>
      )}
    </div>
  );
}
