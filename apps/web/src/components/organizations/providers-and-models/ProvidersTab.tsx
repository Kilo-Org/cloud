import { useId, useRef } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { LockableContainer } from '@/components/organizations/LockableContainer';
import { ProviderCountry } from './ProviderCountry';
import { AccessListToolbar, useListTopOnFilterChange } from './AccessListToolbar';
import { ProviderFilters } from './ProviderFilters';
import { ProviderLogo } from './ProviderLogo';
import { Info } from 'lucide-react';
import {
  BYOK_ONLY_DESCRIPTION,
  DataPrivacyCells,
  ListPrivacyDescription,
  PolicyExplanation,
  RouteRequirements,
  ProviderPolicyTags,
  ZDR_DESCRIPTION,
} from '@/components/organizations/providers-and-models/PolicyPills';
import { KILO_BYOK_ONLY_PROVIDER_DESCRIPTION } from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import type { ProviderRow } from '@/components/organizations/providers-and-models/providersAndModels.types';
import type { PolicyFilters } from '@/components/organizations/providers-and-models/policyFilters';

export function ProvidersTab({
  isLoading,
  canEdit,
  isSaving = false,
  search,
  enabledOnly,
  filters,
  providerHeadquartersFilter,
  providerHeadquartersOptions,
  filteredProviderRows,
  enabledProviderSlugs,
  enabledModelCountByProviderSlug,
  onSearchChange,
  onEnabledOnlyChange,
  onFiltersChange,
  onProviderHeadquartersFilterChange,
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
  filters: PolicyFilters;
  providerHeadquartersFilter: string[];
  providerHeadquartersOptions: string[];
  filteredProviderRows: ReadonlyArray<ProviderRow>;
  enabledProviderSlugs: ReadonlySet<string>;
  enabledModelCountByProviderSlug: ReadonlyMap<string, number>;
  onSearchChange: (value: string) => void;
  onEnabledOnlyChange: (value: boolean) => void;
  onFiltersChange: (value: PolicyFilters) => void;
  onProviderHeadquartersFilterChange: (value: string[]) => void;
  onToggleProviderEnabled: (providerSlug: string, nextEnabled: boolean) => void;
  onSetProvidersEnabled: (providerSlugs: string[], nextEnabled: boolean) => void;
  onOpenProviderDetails: (providerSlug: string) => void;
  scope?: 'organization' | 'group';
  showDetails?: boolean;
  showOpenRouterRequired?: boolean;
}) {
  const id = useId();
  // The organization page scrolls as a whole; the group policy drawer keeps its own scroll area.
  const scrollsWithPage = scope === 'organization';
  const listRef = useRef<HTMLDivElement>(null);
  useListTopOnFilterChange(
    listRef,
    JSON.stringify([search, enabledOnly, filters, providerHeadquartersFilter]),
    scrollsWithPage
  );
  const providersToEnable = filteredProviderRows
    .filter(row => !enabledProviderSlugs.has(row.providerSlug))
    .map(row => row.providerSlug);
  const providersToDisable = filteredProviderRows
    .filter(row => enabledProviderSlugs.has(row.providerSlug))
    .map(row => row.providerSlug);

  return (
    <div className="flex flex-col gap-y-4">
      <div className="text-muted-foreground space-y-1 text-sm">
        <p>
          {scope === 'organization'
            ? 'Choose which providers organization members can use.'
            : 'An enabled provider grants every model it offers, including models the organization disabled.'}
        </p>
        {!isLoading && !canEdit && (
          <p>Only organization owners and admins can change provider access.</p>
        )}
        <PolicyExplanation>
          {scope === 'organization' && (
            <p>Group policies can also give their members access to other providers.</p>
          )}
          <ListPrivacyDescription list={scope === 'group' ? 'group-providers' : 'providers'} />
          {filteredProviderRows.some(row => row.byokOnly) ? (
            <p>BYOK required: {BYOK_ONLY_DESCRIPTION}</p>
          ) : null}
        </PolicyExplanation>
      </div>

      {isLoading ? (
        <div className="text-muted-foreground flex h-40 items-center justify-center text-sm">
          Loading providers...
        </div>
      ) : (
        <LockableContainer>
          <div className="rounded-lg border">
            <div className="bg-muted/50 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
              <div className="text-sm font-medium">Providers</div>
              <div className="text-muted-foreground text-xs">
                {enabledProviderSlugs.size} enabled • {filteredProviderRows.length} shown
              </div>
            </div>

            <AccessListToolbar
              search={search}
              onSearchChange={onSearchChange}
              label="Search providers"
              sticky={scrollsWithPage}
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
            </AccessListToolbar>
            <div className="border-b px-4 py-3">
              <ProviderFilters
                filters={filters}
                onFiltersChange={onFiltersChange}
                showOpenRouter={showOpenRouterRequired}
                headquarters={{
                  selected: providerHeadquartersFilter,
                  options: providerHeadquartersOptions,
                  onChange: onProviderHeadquartersFilterChange,
                }}
              />
            </div>
            <div
              ref={listRef}
              className={cn(
                '@container relative',
                !scrollsWithPage && 'max-h-[560px] overflow-y-auto'
              )}
            >
              <Table aria-label="Providers" className="table-fixed [&_td]:py-1">
                <TableHeader
                  className={cn(
                    'bg-card sticky z-10 border-b-0 shadow-[inset_0_-1px_0_var(--border)] [&_th]:h-9 [&_tr]:h-9 [&_tr]:border-b-0',
                    // Clears the sticky app top bar and toolbar.
                    scrollsWithPage ? 'top-29' : 'top-0'
                  )}
                >
                  <TableRow>
                    <TableHead scope="col" className="w-11 pl-4">
                      <span className="sr-only">Allowed</span>
                    </TableHead>
                    <TableHead scope="col">Provider</TableHead>
                    <TableHead scope="col" className="hidden w-40 @2xl:table-cell">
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

                    return (
                      <TableRow key={row.providerSlug}>
                        <TableCell className="pl-4">
                          <Checkbox
                            id={checkboxId}
                            className="block"
                            checked={checked}
                            disabled={!canEdit || isSaving}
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
                        </TableCell>
                        <TableCell className="hidden truncate @2xl:table-cell">
                          {row.headquarters ? (
                            <ProviderCountry code={row.headquarters} />
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <DataPrivacyCells policy={row} className="hidden px-1 @2xl:table-cell" />
                        <TableCell className="hidden text-right tabular-nums @2xl:table-cell">
                          {row.modelCount}
                        </TableCell>
                        <TableCell className="hidden text-right tabular-nums @2xl:table-cell">
                          {enabledModelCount}
                        </TableCell>
                        {showDetails && (
                          <TableCell className="max-md:px-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-8 max-md:size-11"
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
        </LockableContainer>
      )}
    </div>
  );
}
