import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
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

export function computeModelsTableLayout(
  rowHeights: readonly number[],
  scrollTop: number,
  viewportHeight = MODELS_TABLE_VIEWPORT_HEIGHT,
  overscanRows = MODELS_TABLE_OVERSCAN_ROWS
): ModelsTableLayout {
  const count = rowHeights.length;
  if (count === 0) {
    return { start: 0, end: 0, topSpacerHeight: 0, bottomSpacerHeight: 0, totalHeight: 0 };
  }
  let totalHeight = 0;
  for (let index = 0; index < count; index += 1) {
    totalHeight += normalizeRowHeight(rowHeights[index]);
  }
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const viewportBottom = clampedScrollTop + viewportHeight;
  let firstVisibleRow = count;
  let lastVisibleRow = 0;
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const height = normalizeRowHeight(rowHeights[index]);
    const nextOffset = offset + height;
    if (firstVisibleRow === count && nextOffset > clampedScrollTop) {
      firstVisibleRow = index;
    }
    if (offset < viewportBottom) lastVisibleRow = index + 1;
    offset = nextOffset;
  }
  const start = Math.max(0, firstVisibleRow - overscanRows);
  const end = Math.min(count, Math.max(lastVisibleRow, start + 1) + overscanRows);
  let prefixToEnd = 0;
  let topSpacerHeight = 0;
  for (let index = 0; index < end; index += 1) {
    if (index === start) topSpacerHeight = prefixToEnd;
    prefixToEnd += normalizeRowHeight(rowHeights[index]);
  }
  return {
    start,
    end,
    topSpacerHeight,
    bottomSpacerHeight: totalHeight - prefixToEnd,
    totalHeight,
  };
}

export function computeModelsTableWindow(rowCount: number, scrollTop: number) {
  const count = Math.max(0, Math.floor(rowCount));
  if (count === 0) return { start: 0, end: 0 };
  const totalHeight = count * MODELS_TABLE_ROW_HEIGHT;
  const maxScrollTop = Math.max(0, totalHeight - MODELS_TABLE_VIEWPORT_HEIGHT);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const firstVisibleRow = Math.floor(clampedScrollTop / MODELS_TABLE_ROW_HEIGHT);
  const lastVisibleRow = Math.ceil(
    (clampedScrollTop + MODELS_TABLE_VIEWPORT_HEIGHT) / MODELS_TABLE_ROW_HEIGHT
  );
  const start = Math.max(0, firstVisibleRow - MODELS_TABLE_OVERSCAN_ROWS);
  const end = Math.min(count, Math.max(lastVisibleRow, start + 1) + MODELS_TABLE_OVERSCAN_ROWS);
  return { start, end };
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
  // The organization page scrolls as a whole; the group policy drawer keeps its own scroll area.
  const scrollsWithPage = scope === 'organization';
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const heightCacheRef = useRef<{
    key: string;
    entries: ModelsTableRowHeightCache;
  }>({ key: '', entries: new Map() });
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(MODELS_TABLE_VIEWPORT_HEIGHT);
  const [rowHeightVersion, setRowHeightVersion] = useState(0);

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

  const layout = useMemo(
    () => computeModelsTableLayout(rowHeights, scrollTop, viewportHeight),
    [rowHeights, scrollTop, viewportHeight]
  );

  useEffect(() => {
    if (scrollsWithPage) return;
    setScrollTop(0);
    if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
  }, [filterKey, scrollsWithPage]);

  useLayoutEffect(() => {
    if (isLoading || !scrollsWithPage) return;
    const element = scrollContainerRef.current;
    if (!element) return;
    const updateViewport = () => {
      setScrollTop(Math.max(0, -element.getBoundingClientRect().top));
      setViewportHeight(window.innerHeight);
    };
    updateViewport();
    window.addEventListener('scroll', updateViewport, { passive: true });
    window.addEventListener('resize', updateViewport);
    return () => {
      window.removeEventListener('scroll', updateViewport);
      window.removeEventListener('resize', updateViewport);
    };
  }, [isLoading, scrollsWithPage]);

  useEffect(() => {
    if (isLoading || scrollsWithPage) return;
    const element = scrollContainerRef.current;
    if (!element) return;
    const handleScroll = () => {
      const nextScrollTop = Math.max(0, element.scrollTop);
      setScrollTop(previous => (previous === nextScrollTop ? previous : nextScrollTop));
    };
    element.addEventListener('scroll', handleScroll, { passive: true });
    return () => element.removeEventListener('scroll', handleScroll);
  }, [isLoading, scrollsWithPage]);

  useLayoutEffect(() => {
    if (isLoading) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const measureRows = (elements: Iterable<Element>) => {
      const measurements: Array<readonly [string, number]> = [];
      for (const element of elements) {
        const modelId = element.getAttribute('data-model-id');
        if (!modelId) continue;
        const height = readRenderedRowHeight(element);
        if (height !== null) measurements.push([modelId, height]);
      }
      const changed = updateModelsTableRowHeights(
        heightCacheRef.current.entries,
        measurements,
        Date.now()
      );
      if (changed) setRowHeightVersion(version => version + 1);
    };
    const rowElements = Array.from(container.querySelectorAll('tbody tr[data-model-id]'));
    measureRows(rowElements);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      measureRows(entries.map(entry => entry.target));
    });
    for (const row of rowElements) observer.observe(row);
    return () => observer.disconnect();
  }, [isLoading, layout.start, layout.end, filteredModelRows, cacheKey]);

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
          <div className="rounded-lg border">
            <div className="bg-muted/50 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
              <div className="text-sm font-medium">Models</div>
              <div className="text-muted-foreground text-xs">
                {allowedModelIds.size} enabled •{' '}
                {onlyProviderGrantedCount > 0 &&
                  `${onlyProviderGrantedCount} more granted by providers • `}
                {filteredModelRows.length} shown
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 px-4 pt-3">
              <Input
                value={search}
                onChange={e => onSearchChange(e.target.value)}
                placeholder="Search models…"
                aria-label="Search models"
                className="min-w-40 flex-1"
              />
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
            </div>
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
            <div
              ref={scrollContainerRef}
              className={cn(
                '@container relative',
                // Scroll anchoring would follow the resized spacer rows and move the page.
                scrollsWithPage ? '[overflow-anchor:none]' : 'max-h-[560px] overflow-y-auto'
              )}
            >
              <Table
                aria-label="Models"
                aria-rowcount={filteredModelRows.length + 1}
                className="table-fixed [&_td]:py-1"
              >
                <TableHeader
                  className={cn(
                    'bg-card sticky z-10 border-b-0 shadow-[inset_0_-1px_0_var(--border)] [&_th]:h-9 [&_tr]:h-9 [&_tr]:border-b-0',
                    // Clears the sticky app top bar.
                    scrollsWithPage ? 'top-14' : 'top-0'
                  )}
                >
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
                          <TableHead
                            scope="col"
                            className="hidden w-32 text-center @2xl:table-cell"
                          >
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
                      <TableCell
                        className="p-0"
                        style={{ height: layout.topSpacerHeight, padding: 0 }}
                      />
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
          </div>
        </LockableContainer>
      )}
    </div>
  );
}
