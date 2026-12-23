import { useId } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Separator } from '@/components/ui/separator';
import { RadioButtonGroup } from '@/components/ui/RadioGroup';
import { LockableContainer } from '@/components/organizations/LockableContainer';
import { CollapsibleFilterSection } from '@/components/models/CollapsibleFilterSection';
import { CollapsibleCheckboxFilter } from '@/components/models/CollapsibleCheckboxFilter';
import { ProviderCountry } from './ProviderCountry';
import { ProviderLogo } from './ProviderLogo';
import { Info } from 'lucide-react';
import {
  BYOK_ONLY_DESCRIPTION,
  DataPrivacyCells,
  ListPrivacyDescription,
  RouteRequirements,
  ProviderPolicyTags,
  ZDR_DESCRIPTION,
} from '@/components/organizations/providers-and-models/PolicyPills';
import { KILO_BYOK_ONLY_PROVIDER_DESCRIPTION } from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import type { ProviderRow } from '@/components/organizations/providers-and-models/providersAndModels.types';
import type { ProviderPolicyFilter } from '@/components/organizations/providers-and-models/useProvidersAndModelsAllowListsState';

// Filter values refer to training and retention, the inverse of the displayed protections.
const providerPolicyFilterOptions = [
  { value: 'all', label: 'All' },
  { value: 'no', label: 'Reported' },
  { value: 'yes', label: 'Not guaranteed' },
] satisfies Array<{ value: ProviderPolicyFilter; label: string }>;

function parseProviderPolicyFilter(value: string): ProviderPolicyFilter | null {
  if (value === 'all' || value === 'yes' || value === 'no') return value;
  return null;
}

export function ProvidersTab({
  isLoading,
  canEdit,
  isSaving = false,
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
  showOpenRouterRequired = false,
}: {
  isLoading: boolean;
  canEdit: boolean;
  isSaving?: boolean;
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
  showOpenRouterRequired?: boolean;
}) {
  const id = useId();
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
        <ListPrivacyDescription list="providers" />
        {filteredProviderRows.some(row => row.byokOnly) ? (
          <p>BYOK required: {BYOK_ONLY_DESCRIPTION}</p>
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
                    <div className="text-muted-foreground text-xs">No training</div>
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
                    <div className="text-muted-foreground text-xs" title={ZDR_DESCRIPTION}>
                      ZDR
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
                    renderOption={code => <ProviderCountry code={code} />}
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
                      disabled={!canEdit || isSaving || providersToEnable.length === 0}
                      onClick={() => onSetProvidersEnabled(providersToEnable, true)}
                    >
                      Enable all shown ({providersToEnable.length})
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!canEdit || isSaving || providersToDisable.length === 0}
                      onClick={() => onSetProvidersEnabled(providersToDisable, false)}
                    >
                      Disable all shown ({providersToDisable.length})
                    </Button>
                  </div>
                </div>
                <div className="@container relative max-h-[560px] overflow-y-auto">
                  <Table aria-label="Providers" className="table-fixed [&_td]:py-1">
                    <TableHeader className="bg-card sticky top-0 z-10 border-b-0 shadow-[inset_0_-1px_0_var(--border)] [&_th]:h-9 [&_tr]:h-9 [&_tr]:border-b-0">
                      <TableRow>
                        <TableHead scope="col" className="w-11 pl-4">
                          <span className="sr-only">Allowed</span>
                        </TableHead>
                        <TableHead scope="col">Provider</TableHead>
                        <TableHead scope="col" className="hidden w-36 @2xl:table-cell">
                          Headquarters
                        </TableHead>
                        <TableHead scope="col" className="hidden w-24 text-center @2xl:table-cell">
                          No training
                        </TableHead>
                        <TableHead
                          scope="col"
                          className="hidden w-22 px-1 text-center @2xl:table-cell"
                          title={ZDR_DESCRIPTION}
                        >
                          ZDR
                        </TableHead>
                        <TableHead scope="col" className="hidden w-18 text-right @2xl:table-cell">
                          Models
                        </TableHead>
                        <TableHead scope="col" className="hidden w-18 text-right @2xl:table-cell">
                          Enabled
                        </TableHead>
                        {showDetails && (
                          <TableHead scope="col" className="w-14">
                            <span className="sr-only">Details</span>
                          </TableHead>
                        )}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredProviderRows.map(row => {
                        const checkboxId = `${id}-${row.providerSlug}`;
                        const checked = enabledProviderSlugs.has(row.providerSlug);
                        const enabledModelCount =
                          enabledModelCountByProviderSlug.get(row.providerSlug) ?? 0;
                        const unavailable = Boolean(row.unavailableReason);

                        return (
                          <TableRow key={row.providerSlug}>
                            <TableCell className="pl-4">
                              <Checkbox
                                id={checkboxId}
                                className="block"
                                checked={checked}
                                disabled={!canEdit || isSaving || (unavailable && !checked)}
                                onCheckedChange={nextChecked => {
                                  onToggleProviderEnabled(row.providerSlug, Boolean(nextChecked));
                                }}
                              />
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-2">
                                <label
                                  htmlFor={checkboxId}
                                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2"
                                >
                                  <span className="size-5 shrink-0">
                                    <ProviderLogo provider={row} className="size-5" />
                                  </span>
                                  <span className="min-w-0">
                                    <span className="block truncate text-sm font-medium">
                                      {row.providerDisplayName}
                                    </span>
                                    <span className="text-muted-foreground block truncate text-xs">
                                      {row.providerSlug}
                                    </span>
                                  </span>
                                </label>
                                <RouteRequirements
                                  openRouter={showOpenRouterRequired && row.openRouterRequired}
                                  byok={row.byokOnly || row.allModelsByokOnly}
                                  byokDescription={
                                    row.byokOnly ? undefined : KILO_BYOK_ONLY_PROVIDER_DESCRIPTION
                                  }
                                />
                              </div>
                              <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs @2xl:hidden">
                                <ProviderPolicyTags provider={row} />
                                {row.headquarters && <ProviderCountry code={row.headquarters} />}
                                <span>
                                  {row.modelCount} {row.modelCount === 1 ? 'model' : 'models'} •{' '}
                                  {enabledModelCount} enabled
                                </span>
                              </div>
                              {row.unavailableReason && (
                                <div className="type-label text-status-warning mt-1">
                                  {row.unavailableReason}
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="hidden truncate @2xl:table-cell">
                              {row.headquarters ? (
                                <ProviderCountry code={row.headquarters} />
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <DataPrivacyCells
                              policy={row}
                              className="hidden px-1 @2xl:table-cell"
                            />
                            <TableCell className="hidden text-right tabular-nums @2xl:table-cell">
                              {row.modelCount}
                            </TableCell>
                            <TableCell className="hidden text-right tabular-nums @2xl:table-cell">
                              {enabledModelCount}
                            </TableCell>
                            {showDetails && (
                              <TableCell>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="size-8"
                                  aria-label={`View details for ${row.providerDisplayName}`}
                                  onClick={() => onOpenProviderDetails(row.providerSlug)}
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
                  {filteredProviderRows.length === 0 && (
                    <p className="text-muted-foreground p-3 text-center text-sm">
                      No matching providers
                    </p>
                  )}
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
