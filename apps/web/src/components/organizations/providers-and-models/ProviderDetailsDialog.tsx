import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import { PendingModelNotice } from '@/components/organizations/providers-and-models/PendingModelNotice';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  BYOK_ONLY_DESCRIPTION,
  OfferingPriceCells,
  OfferingSummary,
  RouteRequirements,
  DataPrivacyCells,
  DataPrivacyLegend,
  RegionalPricingLegend,
  ProviderPolicyTags,
} from '@/components/organizations/providers-and-models/PolicyPills';
import { KILO_BYOK_ONLY_OFFERING_DESCRIPTION } from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import type {
  ProviderModelRow,
  ProviderRow,
} from '@/components/organizations/providers-and-models/providersAndModels.types';
import {
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { ProviderCountry } from './ProviderCountry';
import { getProviderDescription } from './providerDescriptions';
import { ProviderLogo } from './ProviderLogo';
import { InferenceRegionFlags } from './InferenceRegionFlags';
import {
  computeModelsTableLayout,
  MODELS_TABLE_ROW_HEIGHT,
  MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS,
  MODELS_TABLE_VIEWPORT_HEIGHT,
  readRenderedRowHeight,
  updateModelsTableRowHeights,
  type ModelsTableRowHeightCache,
} from './virtualTable';

const ProviderModelTableRow = memo(function ProviderModelTableRow({
  model,
  rowIndex,
  isAllowed,
  canEdit,
  showGatewayAvailability,
  dataRegion,
  providerByokOnly,
  isPendingAutoEnable,
  onToggleModelAllowed,
}: {
  model: ProviderModelRow;
  rowIndex: number;
  isAllowed: boolean;
  canEdit: boolean;
  showGatewayAvailability: boolean;
  dataRegion: OrganizationDataRegion | null;
  providerByokOnly: boolean;
  isPendingAutoEnable: boolean;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
}) {
  const kiloByokOnly = !providerByokOnly && model.kiloByokOnly;
  const byokOnly = providerByokOnly || kiloByokOnly;
  const variantSuffix = model.variantId !== model.modelId ? ` (${model.variantId})` : '';
  const modelLabel = `${model.modelName}${variantSuffix}`;
  return (
    <TableRow data-variant-id={model.variantId} aria-rowindex={rowIndex + 2}>
      <TableCell>
        <Checkbox
          aria-label={`Enable ${modelLabel}`}
          checked={isAllowed}
          disabled={!canEdit}
          onCheckedChange={nextChecked => {
            onToggleModelAllowed(model.modelId, Boolean(nextChecked));
          }}
        />
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium">{model.modelName}</span>
          <RouteRequirements
            openRouter={showGatewayAvailability && model.openRouterRequired}
            byok={byokOnly}
            byokDescription={kiloByokOnly ? KILO_BYOK_ONLY_OFFERING_DESCRIPTION : undefined}
          />
        </div>
        <div className="text-muted-foreground mt-0.5 text-xs wrap-anywhere">{model.variantId}</div>
        <OfferingSummary
          offering={model}
          byok={byokOnly}
          region={dataRegion}
          showRegions={showGatewayAvailability}
        />
        {isPendingAutoEnable && (
          <PendingModelNotice
            onKeepDisabled={canEdit ? () => onToggleModelAllowed(model.modelId, false) : undefined}
          />
        )}
      </TableCell>
      <OfferingPriceCells
        offering={model}
        byok={byokOnly}
        region={dataRegion}
        className="max-md:hidden"
      />
      <DataPrivacyCells policy={model} className="max-md:hidden" />
      {showGatewayAvailability ? (
        <TableCell className="text-center max-md:hidden">
          <InferenceRegionFlags
            regions={model.inferenceRegions}
            prices={byokOnly ? undefined : model.regionalPrices}
          />
        </TableCell>
      ) : null}
    </TableRow>
  );
});

export function ProviderDetailsDialog({
  open,
  showGatewayAvailability,
  dataRegion,
  canEdit,
  infoProvider,
  enabledProviderSlugs,
  infoProviderModels,
  allowedModelIds,
  pendingAutoEnable,
  onToggleProviderEnabled,
  onToggleModelAllowed,
  onSetModelsAllowed,
  onClose,
  onCloseAutoFocus,
  footer,
}: {
  open: boolean;
  showGatewayAvailability: boolean;
  dataRegion: OrganizationDataRegion | null;
  canEdit: boolean;
  infoProvider: ProviderRow | null;
  enabledProviderSlugs: ReadonlySet<string>;
  infoProviderModels: ReadonlyArray<ProviderModelRow>;
  allowedModelIds: ReadonlySet<string>;
  pendingAutoEnable?: ReadonlySet<string>;
  onToggleProviderEnabled: (providerSlug: string, nextEnabled: boolean) => void;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
  onSetModelsAllowed: (modelIds: ReadonlyArray<string>, nextAllowed: boolean) => void;
  onClose: () => void;
  onCloseAutoFocus?: ComponentProps<typeof DialogContent>['onCloseAutoFocus'];
  footer?: ReactNode;
}) {
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  // The dialog portal mounts its content after this component's first layout effects, so
  // keep the scroll container in state to rerun them once it exists.
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const tableBodyRef = useRef<HTMLTableSectionElement>(null);
  const heightCacheRef = useRef<{
    key: string;
    entries: ModelsTableRowHeightCache;
    estimatedRowHeight: number | null;
  }>({ key: '', entries: new Map(), estimatedRowHeight: null });
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(MODELS_TABLE_VIEWPORT_HEIGHT);
  const [rowHeightVersion, setRowHeightVersion] = useState(0);

  const providerSlug = infoProvider?.providerSlug ?? '';
  const providerByokOnly = infoProvider?.byokOnly ?? false;
  const cacheKey = [
    providerSlug,
    showGatewayAvailability ? '1' : '0',
    providerByokOnly ? '1' : '0',
    dataRegion ?? '',
  ].join('|');

  if (heightCacheRef.current.key !== cacheKey) {
    // Row heights depend on the provider's content and rendered columns, so discard
    // measured heights when those change.
    heightCacheRef.current = { key: cacheKey, entries: new Map(), estimatedRowHeight: null };
  }

  const isProviderEnabled = infoProvider
    ? enabledProviderSlugs.has(infoProvider.providerSlug)
    : false;
  const description = infoProvider && getProviderDescription(infoProvider.providerSlug);
  const providerModelIds = useMemo(
    () => infoProviderModels.map(model => model.modelId),
    [infoProviderModels]
  );
  const hasModels = providerModelIds.length > 0;
  const allModelsAllowed = providerModelIds.every(modelId => allowedModelIds.has(modelId));
  const noModelsAllowed = providerModelIds.every(
    modelId => !allowedModelIds.has(modelId) && !pendingAutoEnable?.has(modelId)
  );

  const rowHeights = useMemo(() => {
    const { entries, estimatedRowHeight } = heightCacheRef.current;
    const now = Date.now();
    const fallbackHeight = estimatedRowHeight ?? MODELS_TABLE_ROW_HEIGHT;
    return infoProviderModels.map(model => {
      const entry = entries.get(model.variantId);
      if (!entry || now - entry.measuredAt > MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS) {
        return fallbackHeight;
      }
      return entry.height;
    });
  }, [infoProviderModels, cacheKey, rowHeightVersion]);

  const layout = useMemo(
    () => computeModelsTableLayout(rowHeights, scrollTop, viewportHeight),
    [rowHeights, scrollTop, viewportHeight]
  );

  useLayoutEffect(() => {
    if (!scrollElement) return;
    const updateScroll = () => {
      const value = scrollElement.scrollTop;
      const rawScrollTop = Number.isFinite(value) ? Math.max(0, value) : 0;
      // The scroll container also holds the provider preamble and table header, so
      // translate its scroll offset into coordinates relative to the model rows.
      const tableBody = tableBodyRef.current;
      let tableOffset = 0;
      if (
        typeof scrollElement.getBoundingClientRect === 'function' &&
        tableBody &&
        typeof tableBody.getBoundingClientRect === 'function'
      ) {
        const containerRect = scrollElement.getBoundingClientRect();
        const tableRect = tableBody.getBoundingClientRect();
        // Layout-less DOMs report zero-sized rects for every element. Treat their
        // zero delta as no preamble rather than adding scrollTop to it.
        const hasNoLayout =
          containerRect.width === 0 &&
          containerRect.height === 0 &&
          tableRect.width === 0 &&
          tableRect.height === 0;
        if (!hasNoLayout) {
          const delta = tableRect.top - containerRect.top;
          if (Number.isFinite(delta)) tableOffset = Math.max(0, delta + rawScrollTop);
        }
      }
      setScrollTop(Math.max(0, rawScrollTop - tableOffset));
    };
    const updateViewport = () => {
      const height = scrollElement.clientHeight;
      if (Number.isFinite(height) && height > 0) setViewportHeight(height);
    };
    const update = () => {
      updateScroll();
      updateViewport();
    };
    update();
    scrollElement.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      scrollElement.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [scrollElement, providerSlug]);

  useLayoutEffect(() => {
    if (!scrollElement) return;
    const measureRows = (elements: Iterable<Element>) => {
      const measurements: Array<readonly [string, number]> = [];
      for (const element of elements) {
        const variantId = element.getAttribute('data-variant-id');
        if (!variantId) continue;
        const height = readRenderedRowHeight(element);
        if (height !== null) measurements.push([variantId, height]);
      }
      const cache = heightCacheRef.current;
      const changed = updateModelsTableRowHeights(cache.entries, measurements, Date.now());
      let estimateChanged = false;
      if (cache.estimatedRowHeight === null && cache.entries.size > 0) {
        const heights = Array.from(cache.entries.values(), entry => entry.height).sort(
          (a, b) => a - b
        );
        const middle = Math.floor(heights.length / 2);
        const median =
          heights.length % 2 === 0 ? (heights[middle - 1] + heights[middle]) / 2 : heights[middle];
        cache.estimatedRowHeight = Math.max(
          MODELS_TABLE_ROW_HEIGHT,
          Math.round(median * 100) / 100
        );
        estimateChanged = true;
      }
      if (changed || estimateChanged) setRowHeightVersion(version => version + 1);
    };
    const rowElements = Array.from(scrollElement.querySelectorAll('tbody tr[data-variant-id]'));
    measureRows(rowElements);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      measureRows(entries.map(entry => entry.target));
    });
    for (const row of rowElements) observer.observe(row);
    return () => observer.disconnect();
  }, [scrollElement, layout.start, layout.end, infoProviderModels, cacheKey]);

  return (
    <Dialog open={open} onOpenChange={nextOpen => (nextOpen ? null : onClose())}>
      <DialogContent
        className="flex max-h-[85vh] max-w-4xl flex-col max-lg:p-4"
        onOpenAutoFocus={() => {
          const activeElement = document.activeElement;
          previouslyFocusedRef.current =
            activeElement instanceof HTMLElement ? activeElement : null;
        }}
        onCloseAutoFocus={event => {
          onCloseAutoFocus?.(event);
          const previouslyFocused = previouslyFocusedRef.current;
          previouslyFocusedRef.current = null;
          if (event.defaultPrevented) return;
          if (!previouslyFocused?.isConnected) return;
          event.preventDefault();
          previouslyFocused.focus();
        }}
      >
        <DialogHeader className="text-left wrap-anywhere">
          <div className="flex items-center gap-3 max-sm:flex-wrap max-sm:pr-9">
            {infoProvider && <ProviderLogo provider={infoProvider} className="size-6" />}
            <DialogTitle className="leading-none">
              {infoProvider ? infoProvider.providerDisplayName : 'Provider details'}
            </DialogTitle>

            {infoProvider ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={isProviderEnabled}
                  disabled={!canEdit}
                  onCheckedChange={nextChecked => {
                    onToggleProviderEnabled(infoProvider.providerSlug, Boolean(nextChecked));
                  }}
                />
                Enabled
              </label>
            ) : null}
          </div>
          <DialogDescription>
            {infoProvider ? infoProvider.providerSlug : 'Provider details'}
          </DialogDescription>
        </DialogHeader>

        <div
          ref={setScrollElement}
          className="-mx-6 min-h-0 flex-1 space-y-4 overflow-y-auto px-6 max-lg:-mx-4 max-lg:px-4"
        >
          {infoProvider ? (
            <div className="space-y-3">
              {description ? <p className="text-sm">{description}</p> : null}

              <div className="flex min-h-5 flex-wrap items-center gap-2">
                <RouteRequirements byok={infoProvider.byokOnly} />
                <ProviderPolicyTags provider={infoProvider} showScope />
              </div>

              {infoProvider.byokOnly ? (
                <div className="text-muted-foreground text-xs">{BYOK_ONLY_DESCRIPTION}</div>
              ) : null}

              {infoProvider.headquarters ? (
                <div className="text-muted-foreground text-xs">
                  Headquarters:{' '}
                  <span className="text-foreground">
                    <ProviderCountry code={infoProvider.headquarters} />
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground text-xs">
              Enabling or disabling a model here applies to every provider that offers it. Save to
              apply.
            </p>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canEdit || !hasModels || allModelsAllowed}
                onClick={() => onSetModelsAllowed(providerModelIds, true)}
              >
                Select all
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canEdit || !hasModels || noModelsAllowed}
                onClick={() => onSetModelsAllowed(providerModelIds, false)}
              >
                Deselect all
              </Button>
            </div>
          </div>

          <DataPrivacyLegend />
          {(showGatewayAvailability || dataRegion) && <RegionalPricingLegend region={dataRegion} />}

          <div className="relative overflow-x-auto">
            <Table
              aria-label="Provider models"
              aria-rowcount={infoProviderModels.length + 1}
              className="[&_td]:px-1.5 [&_td]:py-2 [&_th]:h-10 [&_th]:px-1.5 [&_tr]:h-10"
            >
              <TableHeader>
                <TableRow>
                  <TableHead className="max-md:w-px">Enabled</TableHead>
                  <TableHead className="w-full">Model</TableHead>
                  <TableHead className="w-px text-right max-md:hidden">In</TableHead>
                  <TableHead className="w-px text-right max-md:hidden">Out</TableHead>
                  <TableHead className="text-center whitespace-nowrap max-md:hidden">
                    No training
                  </TableHead>
                  <TableHead className="text-center max-md:hidden">ZDR</TableHead>
                  {showGatewayAvailability ? (
                    <TableHead className="text-center max-md:hidden">Regions</TableHead>
                  ) : null}
                </TableRow>
              </TableHeader>
              <TableBody ref={tableBodyRef}>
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
                {infoProviderModels.slice(layout.start, layout.end).map((model, offset) => {
                  const rowIndex = layout.start + offset;
                  return (
                    <ProviderModelTableRow
                      key={model.variantId}
                      model={model}
                      rowIndex={rowIndex}
                      isAllowed={allowedModelIds.has(model.modelId)}
                      canEdit={canEdit}
                      showGatewayAvailability={showGatewayAvailability}
                      dataRegion={dataRegion}
                      providerByokOnly={providerByokOnly}
                      isPendingAutoEnable={Boolean(pendingAutoEnable?.has(model.modelId))}
                      onToggleModelAllowed={onToggleModelAllowed}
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
          </div>
        </div>
        {footer}
      </DialogContent>
    </Dialog>
  );
}
