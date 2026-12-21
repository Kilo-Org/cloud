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
  ByokOnlyPriceCell,
  ByokOnlyTag,
  OpenRouterRequiredTag,
  PolicyPill,
  PromptRetentionLegend,
} from '@/components/organizations/providers-and-models/PolicyPills';
import { InferenceRegionFlags } from '@/components/organizations/providers-and-models/InferenceRegionFlags';
import { ProviderLocationDetails } from './ProviderLocationDetails';
import type {
  ModelRow,
  ProviderOffering,
} from '@/components/organizations/providers-and-models/providersAndModels.types';

export function ModelDetailsDialog({
  showGatewayAvailability,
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
}: {
  showGatewayAvailability: boolean;
  open: boolean;
  canEdit: boolean;
  infoModel: ModelRow | null;
  infoBaseModel: {
    description: string;
    context_length: number;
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
}) {
  return (
    <Dialog open={open} onOpenChange={nextOpen => (nextOpen ? null : onClose())}>
      <DialogContent className="flex max-h-[85vh] max-w-4xl flex-col max-lg:p-4">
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

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
          {infoBaseModel ? (
            <div className="space-y-3">
              <MarkdownProse markdown={infoBaseModel.description} />

              <div className="grid grid-cols-1 gap-x-8 gap-y-2 text-xs sm:grid-cols-2">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">Context length</span>
                  <span className="font-medium">
                    {infoBaseModel.context_length.toLocaleString()}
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

          <ProviderLocationDetails providers={offerings} forModel />
          <PromptRetentionLegend />

          <div className="relative overflow-x-auto">
            <Table className="max-lg:[&_td]:px-2 max-lg:[&_th]:px-2">
              <TableHeader>
                <TableRow>
                  <TableHead>Enabled</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead>In</TableHead>
                  <TableHead>Out</TableHead>
                  <TableHead>Trains</TableHead>
                  <TableHead>Retains</TableHead>
                  {showGatewayAvailability ? <TableHead>Regions</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {offerings.map(offering => {
                  const isProviderEnabled = enabledProviderSlugs.has(offering.providerSlug);
                  return (
                    <TableRow key={offering.providerSlug}>
                      <TableCell>
                        <Checkbox
                          className="block"
                          checked={isProviderEnabled}
                          disabled={!canEdit}
                          onCheckedChange={nextChecked => {
                            onToggleProviderEnabled(offering.providerSlug, Boolean(nextChecked));
                          }}
                        />
                      </TableCell>
                      <TableCell className="font-medium whitespace-nowrap">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <div className="flex items-center gap-2">
                            <div className="h-4 w-4 shrink-0">
                              {offering.providerIconUrl ? (
                                <img
                                  src={offering.providerIconUrl}
                                  alt=""
                                  referrerPolicy="no-referrer"
                                  className="h-4 w-4 object-contain"
                                />
                              ) : null}
                            </div>
                            <span>{offering.providerDisplayName}</span>
                          </div>
                          {showGatewayAvailability &&
                          offering.openRouterRequired &&
                          !offering.byokOnly ? (
                            <OpenRouterRequiredTag />
                          ) : null}
                          <ByokOnlyTag
                            value={offering.byokOnly}
                            description={offering.byokOnlyDescription}
                          />
                        </div>
                      </TableCell>
                      {offering.byokOnly ? (
                        <TableCell colSpan={2}>
                          <ByokOnlyPriceCell />
                        </TableCell>
                      ) : (
                        <>
                          <TableCell>{offering.promptPrice}</TableCell>
                          <TableCell>{offering.completionPrice}</TableCell>
                        </>
                      )}
                      <TableCell>
                        <PolicyPill value={offering.trains} variant="trains" />
                      </TableCell>
                      <TableCell>
                        <PolicyPill
                          value={offering.retainsPrompts}
                          variant="retainsPrompts"
                          safetyRetention={offering.safetyRetention}
                        />
                      </TableCell>
                      {showGatewayAvailability ? (
                        <TableCell>
                          <InferenceRegionFlags regions={offering.inferenceRegions} />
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
