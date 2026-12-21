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
  ByokOnlyPriceCell,
  ByokOnlyTag,
  OpenRouterRequiredTag,
  PolicyPill,
  PromptRetentionLegend,
  ProviderPolicyTag,
} from '@/components/organizations/providers-and-models/PolicyPills';
import {
  KILO_BYOK_ONLY_OFFERING_DESCRIPTION,
  type IsKiloByokOnlyOffering,
} from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import type {
  ProviderModelRow,
  ProviderRow,
} from '@/components/organizations/providers-and-models/providersAndModels.types';
import { Fragment } from 'react';
import { ProviderCountry, sortedCountries } from './ProviderCountry';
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
  isKiloByokOnlyOffering,
  onToggleProviderEnabled,
  onToggleModelAllowed,
  onSetModelsAllowed,
  onClose,
}: {
  open: boolean;
  showGatewayAvailability: boolean;
  canEdit: boolean;
  infoProvider: ProviderRow | null;
  enabledProviderSlugs: ReadonlySet<string>;
  infoProviderModels: ReadonlyArray<ProviderModelRow>;
  allowedModelIds: ReadonlySet<string>;
  pendingAutoEnable?: ReadonlySet<string>;
  isKiloByokOnlyOffering: IsKiloByokOnlyOffering;
  onToggleProviderEnabled: (providerSlug: string, nextEnabled: boolean) => void;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
  onSetModelsAllowed: (modelIds: ReadonlyArray<string>, nextAllowed: boolean) => void;
  onClose: () => void;
}) {
  const isProviderEnabled = infoProvider
    ? enabledProviderSlugs.has(infoProvider.providerSlug)
    : false;
  const providerModelIds = infoProviderModels.map(model => model.modelId);
  const hasModels = providerModelIds.length > 0;
  const allModelsAllowed = providerModelIds.every(modelId => allowedModelIds.has(modelId));
  const noModelsAllowed = providerModelIds.every(
    modelId => !allowedModelIds.has(modelId) && !pendingAutoEnable?.has(modelId)
  );

  return (
    <Dialog open={open} onOpenChange={nextOpen => (nextOpen ? null : onClose())}>
      <DialogContent
        className={`flex max-h-[85vh] flex-col ${showGatewayAvailability ? 'max-w-4xl' : 'max-w-3xl'}`}
      >
        <DialogHeader>
          <div className="flex items-center gap-3">
            {infoProvider?.providerIconUrl ? (
              <img
                src={infoProvider.providerIconUrl}
                alt=""
                referrerPolicy="no-referrer"
                className="h-6 w-6 shrink-0 object-contain"
              />
            ) : null}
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

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
          {infoProvider ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <ByokOnlyTag value={infoProvider.byokOnly} />
                {infoProvider.trains || infoProvider.retainsPrompts ? (
                  <span className="text-muted-foreground text-xs">Provider default:</span>
                ) : null}
                <ProviderPolicyTag value={infoProvider.trains} variant="trains" />
                <ProviderPolicyTag value={infoProvider.retainsPrompts} variant="retainsPrompts" />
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

              {infoProvider.datacenters && infoProvider.datacenters.length > 0 ? (
                <div className="text-muted-foreground text-xs">
                  Datacenters:{' '}
                  <span className="text-foreground">
                    {sortedCountries(infoProvider.datacenters).map((code, index) => (
                      <Fragment key={code}>
                        {index > 0 && ', '}
                        <ProviderCountry code={code} />
                      </Fragment>
                    ))}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground text-xs">
              Changes apply to these models across all providers and take effect after you save.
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

          <PromptRetentionLegend />

          <div className="relative overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Enabled</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead>In</TableHead>
                  <TableHead>Out</TableHead>
                  <TableHead>Trains</TableHead>
                  <TableHead>Retains</TableHead>
                  {showGatewayAvailability ? <TableHead>Regions</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {infoProviderModels.map(model => {
                  const isAllowed = allowedModelIds.has(model.modelId);
                  const kiloByokOnly =
                    !!infoProvider &&
                    !infoProvider.byokOnly &&
                    isKiloByokOnlyOffering(model.modelId, infoProvider.providerSlug);
                  const byokOnly = infoProvider?.byokOnly || kiloByokOnly;
                  return (
                    <TableRow key={model.modelId}>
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
                          {showGatewayAvailability && model.openRouterRequired && !byokOnly ? (
                            <OpenRouterRequiredTag />
                          ) : null}
                          <ByokOnlyTag
                            value={kiloByokOnly}
                            description={KILO_BYOK_ONLY_OFFERING_DESCRIPTION}
                          />
                        </div>
                        <div className="text-muted-foreground mt-0.5 text-xs">{model.modelId}</div>
                        {pendingAutoEnable?.has(model.modelId) && (
                          <PendingModelNotice
                            onKeepDisabled={
                              canEdit ? () => onToggleModelAllowed(model.modelId, false) : undefined
                            }
                          />
                        )}
                      </TableCell>
                      {byokOnly ? (
                        <TableCell colSpan={2}>
                          <ByokOnlyPriceCell />
                        </TableCell>
                      ) : (
                        <>
                          <TableCell>{model.promptPrice}</TableCell>
                          <TableCell>{model.completionPrice}</TableCell>
                        </>
                      )}
                      <TableCell>
                        <PolicyPill value={model.trains} variant="trains" />
                      </TableCell>
                      <TableCell>
                        <PolicyPill
                          value={model.retainsPrompts}
                          variant="retainsPrompts"
                          safetyRetention={model.safetyRetention}
                        />
                      </TableCell>
                      {showGatewayAvailability ? (
                        <TableCell>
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
      </DialogContent>
    </Dialog>
  );
}
