/**
 * Hook for fetching and filtering organization models
 *
 * Handles fetching organization configuration and available models.
 */

import { useMemo } from 'react';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import { useCloudAgentModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import { buildContextLengthByModelId } from '@/components/cloud-agent-next/model-context-lengths';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';

type UseOrganizationModelsReturn = {
  /** Models formatted for the ModelCombobox component */
  modelOptions: ModelOption[];
  /** Whether models are still loading */
  isLoadingModels: boolean;
  hasLoadedModels: boolean;
  catalogFailed: boolean;
  catalogChecking: boolean;
  cloudAgentModelAvailable?: boolean;
  refreshCatalog: () => Promise<unknown>;
  invalidateCatalog: () => void;
  /** Context windows keyed by exact catalog model ID */
  contextLengthByModelId: ReadonlyMap<string, number>;
};

/**
 * Fetches and filters models based on organization configuration.
 *
 * If organizationId is provided, the models API applies org access policy.
 *
 * @param organizationId - Optional organization ID to filter models for
 * @param enabled - Whether the Gateway model catalog should be fetched
 */
export function useOrganizationModels(
  organizationId?: string,
  enabled = true,
  cloudAgentSelectedModel?: string,
  chatKey: string | null = null
): UseOrganizationModelsReturn {
  // Fetch models for the model selector
  const {
    data: openRouterModels,
    isLoading: isLoadingOpenRouter,
    isChecking,
    error,
    refetch,
    invalidate,
  } = useCloudAgentModelSelectorList({
    organizationId,
    enabled,
    chatKey,
    model: cloudAgentSelectedModel,
    cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
  });

  // Format models for the combobox
  const modelOptions = useMemo<ModelOption[]>(() => {
    return (
      openRouterModels?.data.map(model => ({
        id: model.id,
        name: modelNameWithRetirement(model),
        isFree: model.isFree,
        mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
        hasUserByokAvailable: model.hasUserByokAvailable,
        variants: model.opencode?.variants ? Object.keys(model.opencode.variants) : undefined,
      })) ?? []
    );
  }, [openRouterModels]);

  const contextLengthByModelId = useMemo(
    () => buildContextLengthByModelId(openRouterModels?.data ?? []),
    [openRouterModels]
  );

  return {
    modelOptions,
    isLoadingModels: enabled && isLoadingOpenRouter,
    hasLoadedModels: openRouterModels !== undefined,
    catalogFailed: Boolean(error),
    catalogChecking: isChecking,
    cloudAgentModelAvailable: openRouterModels?.cloudAgentModelAvailable,
    refreshCatalog: refetch,
    invalidateCatalog: invalidate,
    contextLengthByModelId,
  };
}
