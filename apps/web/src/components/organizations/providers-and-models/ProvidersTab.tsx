import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { RadioButtonGroup } from '@/components/ui/RadioGroup';
import { LockableContainer } from '@/components/organizations/LockableContainer';
import { CollapsibleFilterSection } from '@/components/models/CollapsibleFilterSection';
import { CollapsibleCheckboxFilter } from '@/components/models/CollapsibleCheckboxFilter';
import { Info } from 'lucide-react';
import { InferenceRegionFlags } from './InferenceRegionFlags';
import {
  BYOK_ONLY_DESCRIPTION,
  ByokOnlyTag,
  ProviderPolicyTag,
  RETAINS_PROMPTS_DESCRIPTION,
} from '@/components/organizations/providers-and-models/PolicyPills';
import type { ProviderRow } from '@/components/organizations/providers-and-models/providersAndModels.types';
import type { ProviderPolicyFilter } from '@/components/organizations/providers-and-models/useProvidersAndModelsAllowListsState';

const providerPolicyFilterOptions = [
  { value: 'all', label: 'All' },
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
] satisfies Array<{ value: ProviderPolicyFilter; label: string }>;

function parseProviderPolicyFilter(value: string): ProviderPolicyFilter | null {
  if (value === 'all' || value === 'yes' || value === 'no') return value;
  return null;
}

export function ProvidersTab({
  isLoading,
  canEdit,
  search,
  enabledOnly,
  providerTrainsFilter,
  providerRetainsPromptsFilter,
  providerLocationsFilter,
  providerLocationOptions,
  filteredProviderRows,
  enabledProviderSlugs,
  enabledModelCountByProviderSlug,
  onSearchChange,
  onEnabledOnlyChange,
  onProviderTrainsFilterChange,
  onProviderRetainsPromptsFilterChange,
  onProviderLocationsFilterChange,
  onToggleProviderEnabled,
  onSetProvidersEnabled,
  onOpenProviderDetails,
  scope = 'organization',
  showDetails = true,
  showGatewayAvailability = false,
}: {
  isLoading: boolean;
  canEdit: boolean;
  search: string;
  enabledOnly: boolean;
  providerTrainsFilter: ProviderPolicyFilter;
  providerRetainsPromptsFilter: ProviderPolicyFilter;
  providerLocationsFilter: string[];
  providerLocationOptions: string[];
  filteredProviderRows: ReadonlyArray<ProviderRow>;
  enabledProviderSlugs: ReadonlySet<string>;
  enabledModelCountByProviderSlug: ReadonlyMap<string, number>;
  onSearchChange: (value: string) => void;
  onEnabledOnlyChange: (value: boolean) => void;
  onProviderTrainsFilterChange: (value: ProviderPolicyFilter) => void;
  onProviderRetainsPromptsFilterChange: (value: ProviderPolicyFilter) => void;
  onProviderLocationsFilterChange: (value: string[]) => void;
  onToggleProviderEnabled: (providerSlug: string, nextEnabled: boolean) => void;
  onSetProvidersEnabled: (providerSlugs: string[], nextEnabled: boolean) => void;
  onOpenProviderDetails: (providerSlug: string) => void;
  scope?: 'organization' | 'group';
  showDetails?: boolean;
  showGatewayAvailability?: boolean;
}) {
  const providersToEnable = filteredProviderRows
    .filter(row => !row.unavailableReason && !enabledProviderSlugs.has(row.providerSlug))
    .map(row => row.providerSlug);
  const providersToDisable = filteredProviderRows
    .filter(row => enabledProviderSlugs.has(row.providerSlug))
    .map(row => row.providerSlug);

  return (
    <div className="flex flex-col gap-y-4">
      <div className="text-muted-foreground space-y-1 text-sm">
        <p>
          {scope === 'organization'
            ? 'Enable which providers organization members can use. A group policy in "Specific models and providers" mode gives its own members the providers it selects.'
            : 'Grant models offered by enabled providers through this policy.'}
        </p>
        <p>
          Provider policy badges and filters reflect provider defaults. Training and prompt
          retention policies can differ for individual models.
        </p>
        {showGatewayAvailability ? (
          <p>
            Regions show where at least one model supports regional inference. View provider details
            for each model’s regions.
          </p>
        ) : null}
        {filteredProviderRows.some(row => row.byokOnly) ? (
          <p>BYOK only: {BYOK_ONLY_DESCRIPTION}</p>
        ) : null}
      </div>

      {isLoading ? (
        <div className="text-muted-foreground flex h-40 items-center justify-center text-sm">
          Loading providers...
        </div>
      ) : (
        <LockableContainer>
          <div className="flex flex-col gap-4 lg:flex-row">
            <div className="shrink-0 lg:w-80">
              <div className="rounded-lg border p-4">
                <div className="text-sm font-medium">Filters</div>
                <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-1">
                  <div className="space-y-2">
                    <div className="text-muted-foreground text-xs">Trains</div>
                    <RadioButtonGroup
                      options={providerPolicyFilterOptions}
                      value={providerTrainsFilter}
                      onChange={value => {
                        const next = parseProviderPolicyFilter(value);
                        if (next) {
                          onProviderTrainsFilterChange(next);
                        }
                      }}
                    />
                  </div>
                  <div className="space-y-2">
                    <div
                      className="text-muted-foreground text-xs"
                      title={RETAINS_PROMPTS_DESCRIPTION}
                    >
                      Retains
                    </div>
                    <RadioButtonGroup
                      options={providerPolicyFilterOptions}
                      value={providerRetainsPromptsFilter}
                      onChange={value => {
                        const next = parseProviderPolicyFilter(value);
                        if (next) {
                          onProviderRetainsPromptsFilterChange(next);
                        }
                      }}
                    />
                  </div>
                </div>

                <Separator className="my-4" />

                <CollapsibleFilterSection title="Provider location" defaultExpanded={false}>
                  <CollapsibleCheckboxFilter
                    options={providerLocationOptions}
                    selected={providerLocationsFilter}
                    onChange={onProviderLocationsFilterChange}
                    maxVisible={12}
                  />
                </CollapsibleFilterSection>
              </div>
            </div>

            <div className="min-w-0 flex-1">
              <div className="rounded-lg border">
                <div className="bg-muted/50 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
                  <div className="text-sm font-medium">Providers</div>
                  <div className="text-muted-foreground text-xs">
                    {enabledProviderSlugs.size} enabled • {filteredProviderRows.length} shown
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
                  <Input
                    value={search}
                    onChange={e => onSearchChange(e.target.value)}
                    placeholder="Search providers…"
                    aria-label="Search providers"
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
                      disabled={!canEdit || providersToEnable.length === 0}
                      onClick={() => onSetProvidersEnabled(providersToEnable, true)}
                    >
                      Enable all shown ({providersToEnable.length})
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!canEdit || providersToDisable.length === 0}
                      onClick={() => onSetProvidersEnabled(providersToDisable, false)}
                    >
                      Disable all shown ({providersToDisable.length})
                    </Button>
                  </div>
                </div>
                <div className="max-h-[560px] overflow-y-auto">
                  {showGatewayAvailability && filteredProviderRows.length > 0 ? (
                    <div className="bg-background text-muted-foreground sticky top-0 z-10 flex justify-between border-b px-4 py-2 text-xs font-medium">
                      <span>Provider</span>
                      <span className="w-28">Regions</span>
                    </div>
                  ) : null}
                  {filteredProviderRows.map(row => {
                    const checked = enabledProviderSlugs.has(row.providerSlug);
                    const modelLabel = row.modelCount === 1 ? 'model' : 'models';
                    const enabledModelCount =
                      enabledModelCountByProviderSlug.get(row.providerSlug) ?? 0;
                    const unavailable = Boolean(row.unavailableReason);

                    return (
                      <label
                        key={row.providerSlug}
                        className="hover:bg-muted/50 flex cursor-pointer items-start gap-3 border-b px-4 py-3 last:border-b-0"
                      >
                        <Checkbox
                          checked={checked}
                          disabled={!canEdit || (unavailable && !checked)}
                          onCheckedChange={nextChecked => {
                            onToggleProviderEnabled(row.providerSlug, Boolean(nextChecked));
                          }}
                          className="mt-1"
                        />

                        <div className="min-w-0 flex-1">
                          <div className="flex items-start gap-2">
                            <div className="mt-0.5 h-5 w-5 shrink-0">
                              {row.providerIconUrl ? (
                                <img
                                  src={row.providerIconUrl}
                                  alt=""
                                  referrerPolicy="no-referrer"
                                  className="h-5 w-5 object-contain"
                                />
                              ) : null}
                            </div>
                            <div className="min-w-0">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <div className="min-w-0 truncate text-sm font-medium">
                                  {row.providerDisplayName}
                                </div>
                                <ByokOnlyTag value={row.byokOnly} />
                                <ProviderPolicyTag value={row.trains} variant="trains" />
                                <ProviderPolicyTag
                                  value={row.retainsPrompts}
                                  variant="retainsPrompts"
                                />
                              </div>
                              <div className="text-muted-foreground mt-0.5 truncate text-xs">
                                {row.providerSlug}
                              </div>
                              {row.unavailableReason && (
                                <div className="type-label text-status-warning mt-1">
                                  {row.unavailableReason}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-2 text-xs">
                            {showDetails && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-5 w-5 shrink-0 p-0"
                                aria-label="View provider details"
                                onPointerDown={e => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                }}
                                onMouseDown={e => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                }}
                                onClick={e => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  onOpenProviderDetails(row.providerSlug);
                                }}
                              >
                                <Info className="h-4 w-4" />
                              </Button>
                            )}

                            <span>
                              Offers {row.modelCount} {modelLabel}
                              {enabledModelCount > 0 ? <> • {enabledModelCount} enabled</> : null}
                            </span>
                          </div>
                        </div>
                        {showGatewayAvailability ? (
                          <div className="w-28 shrink-0">
                            <InferenceRegionFlags regions={row.vercelInferenceRegions ?? []} />
                          </div>
                        ) : null}
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {!canEdit ? (
            <div className="text-muted-foreground text-sm">
              Only organization owners can edit provider access.
            </div>
          ) : null}
        </LockableContainer>
      )}
    </div>
  );
}
