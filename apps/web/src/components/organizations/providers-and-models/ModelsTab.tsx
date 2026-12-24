import { useId } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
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
  const modelsToEnable = enabledOnly
    ? []
    : filteredModelRows
        .filter(row => !row.unavailableReason && !allowedModelIds.has(row.modelId))
        .map(row => row.modelId);
  const modelsToDisable = filteredModelRows
    .filter(row => allowedModelIds.has(row.modelId) || pendingAutoEnable?.has(row.modelId))
    .map(row => row.modelId);

  const excludedRegion = OrganizationDataRegionSchema.options.find(
    region => filters?.region === `not-${region}`
  );

  const onlyProviderGrantedCount = providerGrantsByModelId
    ? [...providerGrantsByModelId.keys()].filter(modelId => !allowedModelIds.has(modelId)).length
    : 0;

  return (
    <div className="flex flex-col gap-y-4">
      <div className="text-muted-foreground space-y-1 text-sm">
        <p>
          {scope === 'organization'
            ? `Disable specific models for organization members. ${newModelsDisabledByDefault ? 'New models are disabled by default, as set on the Advanced policies tab.' : 'New models from enabled providers are enabled by default.'} A group policy in "Specific models and providers" mode gives its own members the models and providers it selects.`
            : 'An enabled model can use any provider, including providers the organization disabled.'}
        </p>
        {routePolicyByModelId && <ListPrivacyDescription list="models" />}
        {routePolicyByModelId && showRegions && (
          <p>
            <strong className="text-foreground font-medium">Regions:</strong> where at least one
            enabled provider can keep inference for requests paid with Kilo credits. A dash means
            none is reported. Requests with your own key ignore the inference region.
          </p>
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
              <div className="flex flex-wrap gap-2">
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
                      the models here.
                    </p>
                  )}
                </div>
              )}
            </div>
            <div className="@container relative max-h-[560px] overflow-y-auto">
              <Table aria-label="Models" className="table-fixed [&_td]:py-1">
                <TableHeader className="bg-card sticky top-0 z-10 border-b-0 shadow-[inset_0_-1px_0_var(--border)] [&_th]:h-9 [&_tr]:h-9 [&_tr]:border-b-0">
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
                  {filteredModelRows.map(row => {
                    const checkboxId = `${id}-${row.modelId}`;
                    const checked = allowedModelIds.has(row.modelId);
                    const providerCount = row.providerSlugs.length;
                    const enabledProviderCount = row.providerSlugs.filter(slug =>
                      enabledProviderSlugs.has(slug)
                    ).length;
                    const noEnabledProviders =
                      showEnabledProviders && checked && enabledProviderCount === 0;
                    const routePolicy = routePolicyByModelId?.get(row.modelId);
                    const providerGrants = providerGrantsByModelId?.get(row.modelId);
                    const unavailable = Boolean(row.unavailableReason);
                    return (
                      <TableRow key={row.modelId}>
                        <TableCell className="pl-4">
                          <Checkbox
                            id={checkboxId}
                            className="block"
                            checked={checked}
                            disabled={!canEdit || isSaving || (unavailable && !checked)}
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
                                <span className="block truncate text-sm font-medium">
                                  {row.modelName}
                                </span>
                                <span className="text-muted-foreground block truncate text-xs">
                                  {row.modelId}
                                </span>
                              </span>
                            </label>
                            {showEnabledProviders && (
                              <RouteRequirements
                                openRouter={
                                  showOpenRouterRequired && routePolicy?.openRouterRequired
                                }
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
                                  <TriangleAlert
                                    aria-hidden="true"
                                    className="inline size-3.5 align-text-bottom"
                                  />
                                )}{' '}
                                {enabledProviderCount} enabled
                                {noEnabledProviders && (
                                  <span className="sr-only">
                                    : no enabled provider offers this model
                                  </span>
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
                          {pendingAutoEnable?.has(row.modelId) && (
                            <PendingModelNotice
                              isSaving={isSaving}
                              onKeepDisabled={
                                canEdit ? () => onToggleModelAllowed(row.modelId, false) : undefined
                              }
                            />
                          )}
                          {row.unavailableReason && (
                            <div className="type-label text-status-warning mt-1">
                              {row.unavailableReason}
                            </div>
                          )}
                        </TableCell>
                        {routePolicyByModelId && (
                          <>
                            <DataPrivacyCells
                              policy={routePolicy ?? { trains: true, retainsPrompts: true }}
                              className="hidden @2xl:table-cell"
                            />
                            {showRegions && (
                              <TableCell className="hidden text-center @2xl:table-cell">
                                <InferenceRegionFlags
                                  regions={routePolicy?.inferenceRegions ?? []}
                                />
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
                                <span className="sr-only">
                                  : no enabled provider offers this model
                                </span>
                              </span>
                            ) : checked ? (
                              enabledProviderCount
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                        )}
                        {providerGrantsByModelId && (
                          <TableCell className="hidden truncate pl-6 @2xl:table-cell">
                            {providerGrants ? (
                              <ProviderGrants names={providerGrants} />
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                        )}
                        {showDetails && (
                          <TableCell>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              aria-label={`View details for ${row.modelName}`}
                              onClick={() => onOpenModelDetails(row.modelId)}
                            >
                              <Info className="size-4" />
                            </Button>
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              {filteredModelRows.length === 0 && (
                <p className="text-muted-foreground p-3 text-center text-sm">No matching models</p>
              )}
            </div>
          </div>

          {!canEdit ? (
            <div className="text-muted-foreground text-sm">
              Only organization owners can edit model access.
            </div>
          ) : null}
        </LockableContainer>
      )}
    </div>
  );
}
