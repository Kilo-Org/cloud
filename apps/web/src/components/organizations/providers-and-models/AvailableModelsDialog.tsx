'use client';

import { useMemo, useRef, type ComponentProps } from 'react';
import type { OpenRouterPricing } from '@kilocode/db/schema-types';
import { getSnapshotModelVariantId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { getUndiscountedDisplayRates } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
import { useOpenRouterModelsAndProviders } from '@/lib/hooks/use-openrouter-models';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useOrganizationAvailableModels } from '@/app/api/organizations/hooks';
import { List } from 'lucide-react';
import { LoadingCard } from '@/components/LoadingCard';
import { ErrorCard } from '@/components/ErrorCard';
import { formatModelPrices } from '@/components/models/util';

type AvailableModelsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: ComponentProps<typeof DialogContent>['onCloseAutoFocus'];
  organizationId: string;
};

export function AvailableModelsDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  organizationId,
}: AvailableModelsDialogProps) {
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const {
    data: modelsData,
    isLoading,
    error,
    refetch,
  } = useOrganizationAvailableModels(organizationId, { enabled: open });
  const { providers: providerGroups } = useOpenRouterModelsAndProviders(open);

  // Catalog pricing only carries token rates, so image, transcription, and
  // flat-rate charges come from the provider listings' display rates.
  const displayPricingByModelId = useMemo(() => {
    const ratesByModelId = new Map<string, NonNullable<OpenRouterPricing['display_pricing']>>();
    for (const provider of providerGroups) {
      if (provider.byokOnly) continue;
      for (const model of provider.models) {
        if (!model.endpoint) continue;
        const displayPricing = getUndiscountedDisplayRates(model.endpoint.pricing);
        if (!displayPricing) continue;
        const modelId = getSnapshotModelVariantId(model);
        if (!ratesByModelId.has(modelId)) {
          ratesByModelId.set(modelId, displayPricing);
        }
      }
    }
    return ratesByModelId;
  }, [providerGroups]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-2xl"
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
        <DialogHeader>
          <DialogTitle className="flex items-center space-x-2">
            <List className="h-5 w-5" />
            <span>Available Models</span>
          </DialogTitle>
          <DialogDescription>
            {modelsData
              ? `${modelsData.data.length} ${modelsData.data.length === 1 ? 'model' : 'models'} available to you in this organization`
              : 'All models available to this organization'}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[60vh] overflow-y-auto">
          {isLoading && (
            <div className="flex items-center justify-center py-8">
              <LoadingCard title="" description="Loading models..." rowCount={3} />
            </div>
          )}

          {error && (
            <ErrorCard
              title="Error loading models"
              description="Failed to load available models"
              error={error instanceof Error ? error : new Error('Unknown error')}
              onRetry={() => refetch()}
            />
          )}

          {modelsData && (
            <div className="space-y-2">
              {modelsData.data.map(model => {
                const displayPricing = displayPricingByModelId.get(model.id);
                const pricing = displayPricing
                  ? { ...model.pricing, display_pricing: displayPricing }
                  : model.pricing;
                const prices = formatModelPrices(
                  pricing,
                  model.architecture.output_modalities,
                  '/1M'
                );

                return (
                  <div
                    key={model.id}
                    className="bg-card hover:bg-accent/50 rounded-lg border border-primary/20 p-3 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-4">
                      <code className="font-mono text-sm font-medium">{model.id}</code>
                      <span className="text-muted-foreground text-xs whitespace-nowrap">
                        {prices.promptPrice} prompt, {prices.completionPrice} completion
                      </span>
                    </div>
                  </div>
                );
              })}
              {modelsData.data.length === 0 && (
                <div className="text-muted-foreground py-8 text-center">No models available</div>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
