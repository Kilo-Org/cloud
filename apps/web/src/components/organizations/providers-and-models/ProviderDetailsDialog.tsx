import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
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
  ProviderPolicyTags,
} from '@/components/organizations/providers-and-models/PolicyPills';
import { KILO_BYOK_ONLY_OFFERING_DESCRIPTION } from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import type {
  ProviderModelRow,
  ProviderRow,
} from '@/components/organizations/providers-and-models/providersAndModels.types';
import type { ReactNode } from 'react';
import { ProviderCountry } from './ProviderCountry';
import { getProviderDescription } from './providerDescriptions';
import { ProviderLogo } from './ProviderLogo';
import { InferenceRegionFlags } from './InferenceRegionFlags';

export function ProviderDetailsDialog({
  open,
  showGatewayAvailability,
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
  footer,
}: {
  open: boolean;
  showGatewayAvailability: boolean;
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
  footer?: ReactNode;
}) {
  const isProviderEnabled = infoProvider
    ? enabledProviderSlugs.has(infoProvider.providerSlug)
    : false;
  const description = infoProvider && getProviderDescription(infoProvider.providerSlug);
  const providerModelIds = infoProviderModels.map(model => model.modelId);
  const hasModels = providerModelIds.length > 0;
  const allModelsAllowed = providerModelIds.every(modelId => allowedModelIds.has(modelId));
  const noModelsAllowed = providerModelIds.every(
    modelId => !allowedModelIds.has(modelId) && !pendingAutoEnable?.has(modelId)
  );

  return (
    <Dialog open={open} onOpenChange={nextOpen => (nextOpen ? null : onClose())}>
      <DialogContent className="flex max-h-[85vh] max-w-4xl flex-col max-lg:p-4">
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

        <div className="-mx-6 min-h-0 flex-1 space-y-4 overflow-y-auto px-6 max-lg:-mx-4 max-lg:px-4">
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

          <div className="relative overflow-x-auto">
            <Table className="[&_td]:px-1.5 [&_td]:py-2 [&_th]:h-10 [&_th]:px-1.5 [&_tr]:h-10">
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
              <TableBody>
                {infoProviderModels.map(model => {
                  const isAllowed = allowedModelIds.has(model.modelId);
                  const kiloByokOnly = !infoProvider?.byokOnly && model.kiloByokOnly;
                  const byokOnly = infoProvider?.byokOnly || kiloByokOnly;
                  return (
                    <TableRow key={model.variantId}>
                      <TableCell>
                        <Checkbox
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
                            byokDescription={
                              kiloByokOnly ? KILO_BYOK_ONLY_OFFERING_DESCRIPTION : undefined
                            }
                          />
                        </div>
                        <div className="text-muted-foreground mt-0.5 text-xs wrap-anywhere">
                          {model.variantId}
                        </div>
                        <OfferingSummary
                          offering={model}
                          byok={byokOnly}
                          showRegions={showGatewayAvailability}
                        />
                        {pendingAutoEnable?.has(model.modelId) && (
                          <PendingModelNotice
                            onKeepDisabled={
                              canEdit ? () => onToggleModelAllowed(model.modelId, false) : undefined
                            }
                          />
                        )}
                      </TableCell>
                      <OfferingPriceCells
                        pricing={model}
                        byok={byokOnly}
                        className="max-md:hidden"
                      />
                      <DataPrivacyCells policy={model} className="max-md:hidden" />
                      {showGatewayAvailability ? (
                        <TableCell className="text-center max-md:hidden">
                          <InferenceRegionFlags regions={model.inferenceRegions} />
                        </TableCell>
                      ) : null}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
        {footer}
      </DialogContent>
    </Dialog>
  );
}
