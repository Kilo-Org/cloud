import { useRef, type ComponentProps, type ReactNode } from 'react';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { MarkdownProse } from '@/components/security-agent/MarkdownProse';
import {
  OfferingPriceCells,
  OfferingSummary,
  RouteRequirements,
  DataPrivacyCells,
  DataPrivacyLegend,
  RegionalPricingLegend,
} from '@/components/organizations/providers-and-models/PolicyPills';
import { InferenceRegionFlags } from '@/components/organizations/providers-and-models/InferenceRegionFlags';
import { ProviderLogo } from './ProviderLogo';
import type {
  ModelRow,
  ProviderOffering,
} from '@/components/organizations/providers-and-models/providersAndModels.types';

export function ModelDetailsDialog({
  showGatewayAvailability,
  dataRegion,
  open,
  canEdit,
  infoModel,
  infoBaseModel,
  offerings,
  allowedModelIds,
  enabledProviderSlugs,
  onToggleModelAllowed,
  onToggleProviderEnabled,
  onClose,
  onCloseAutoFocus,
  footer,
}: {
  showGatewayAvailability: boolean;
  dataRegion: OrganizationDataRegion | null;
  open: boolean;
  canEdit: boolean;
  infoModel: ModelRow | null;
  infoBaseModel: {
    description: string;
    context_length: number | null;
    author: string;
    input_modalities: string[];
    output_modalities: string[];
  } | null;
  offerings: ReadonlyArray<ProviderOffering>;
  allowedModelIds: ReadonlySet<string>;
  enabledProviderSlugs: ReadonlySet<string>;
  onToggleModelAllowed: (modelId: string, nextAllowed: boolean) => void;
  onToggleProviderEnabled: (providerSlug: string, nextEnabled: boolean) => void;
  onClose: () => void;
  onCloseAutoFocus?: ComponentProps<typeof DialogContent>['onCloseAutoFocus'];
  footer?: ReactNode;
}) {
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  return (
    <Dialog open={open} onOpenChange={nextOpen => (nextOpen ? null : onClose())}>
      <DialogContent
        className="flex max-h-[85vh] max-w-3xl flex-col max-lg:p-4"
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
          <div className="flex flex-wrap items-center gap-3 pr-9">
            <DialogTitle className="leading-none">
              {infoModel ? infoModel.modelName : 'Model details'}
            </DialogTitle>

            {infoModel ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={allowedModelIds.has(infoModel.modelId)}
                  disabled={!canEdit}
                  onCheckedChange={nextChecked => {
                    onToggleModelAllowed(infoModel.modelId, Boolean(nextChecked));
                  }}
                />
                Enabled
              </label>
            ) : null}
          </div>
          <DialogDescription>{infoModel ? infoModel.modelId : 'Model details'}</DialogDescription>
        </DialogHeader>

        <div className="-mx-6 min-h-0 flex-1 space-y-4 overflow-y-auto px-6 max-lg:-mx-4 max-lg:px-4">
          {infoBaseModel ? (
            <div className="space-y-3">
              <MarkdownProse markdown={infoBaseModel.description} />

              <div className="grid grid-cols-1 gap-x-8 gap-y-2 text-xs sm:grid-cols-2">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">Context length</span>
                  <span className="font-medium">
                    {infoBaseModel.context_length?.toLocaleString() ?? '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">Author</span>
                  <span className="font-medium">{infoBaseModel.author}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">Input</span>
                  <span className="font-medium">
                    {infoBaseModel.input_modalities.join(', ') || '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">Output</span>
                  <span className="font-medium">
                    {infoBaseModel.output_modalities.join(', ') || '—'}
                  </span>
                </div>
              </div>
            </div>
          ) : null}

          <DataPrivacyLegend />
          {(showGatewayAvailability || dataRegion) && <RegionalPricingLegend region={dataRegion} />}

          <div className="relative overflow-x-auto">
            <Table className="[&_td]:px-1.5 [&_td]:py-2 [&_th]:h-10 [&_th]:px-1.5 [&_tr]:h-10">
              <TableHeader>
                <TableRow>
                  <TableHead className="max-md:w-px">Enabled</TableHead>
                  <TableHead>Provider</TableHead>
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
                {offerings.map(offering => {
                  const isProviderEnabled = enabledProviderSlugs.has(offering.providerSlug);
                  return (
                    <TableRow key={offering.providerSlug}>
                      <TableCell>
                        <Checkbox
                          aria-label={`${offering.providerDisplayName} enabled`}
                          className="block"
                          checked={isProviderEnabled}
                          disabled={!canEdit}
                          onCheckedChange={nextChecked => {
                            onToggleProviderEnabled(offering.providerSlug, Boolean(nextChecked));
                          }}
                        />
                      </TableCell>
                      <TableCell className="font-medium whitespace-nowrap">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                          <div className="flex items-center gap-2">
                            <div className="size-4 shrink-0">
                              <ProviderLogo provider={offering} className="size-4" />
                            </div>
                            <span>{offering.providerDisplayName}</span>
                          </div>
                          <RouteRequirements
                            openRouter={showGatewayAvailability && offering.openRouterRequired}
                            byok={offering.byokOnly}
                            byokDescription={offering.byokOnlyDescription}
                          />
                        </div>
                        <OfferingSummary
                          offering={offering}
                          byok={offering.byokOnly}
                          region={dataRegion}
                          showRegions={showGatewayAvailability}
                        />
                      </TableCell>
                      <OfferingPriceCells
                        offering={offering}
                        byok={offering.byokOnly}
                        region={dataRegion}
                        className="max-md:hidden"
                      />
                      <DataPrivacyCells policy={offering} className="max-md:hidden" />
                      {showGatewayAvailability ? (
                        <TableCell className="text-center max-md:hidden">
                          <InferenceRegionFlags
                            regions={offering.inferenceRegions}
                            prices={offering.byokOnly ? undefined : offering.regionalPrices}
                          />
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
