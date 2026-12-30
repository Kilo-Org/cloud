import { useMemo } from 'react';
import { useOrganizationDefaults } from '@/app/api/organizations/hooks';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import { catalogModelToOption } from '@/components/shared/model-option';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import type { OrganizationModelAudience } from '@kilocode/app-shared/organizations';

const MODEL_CATALOG_CACHE_OPTIONS = {
  staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
  gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
};

type UseOrganizationModelsReturn = {
  modelOptions: ModelOption[];
  isLoadingModels: boolean;
  /** True once the enabled catalog request has produced data. */
  isCatalogLoaded: boolean;
  defaultModel: string | undefined;
};

/**
 * If organizationId is provided, the models API applies org access policy.
 *
 * @param audience - Who runs the selected model; see {@link OrganizationModelAudience}
 * @param enabled - Whether the model catalog should be fetched
 */
export function useOrganizationModels(
  organizationId?: string,
  audience: OrganizationModelAudience = 'member',
  enabled = true
): UseOrganizationModelsReturn {
  const {
    data: openRouterModels,
    isLoading: isLoadingOpenRouter,
    error: catalogError,
  } = useModelSelectorList(organizationId, enabled, audience, MODEL_CATALOG_CACHE_OPTIONS);

  const { data: defaultsData } = useOrganizationDefaults(organizationId);

  const modelOptions = useMemo<ModelOption[]>(() => {
    return openRouterModels?.data.map(catalogModelToOption) ?? [];
  }, [openRouterModels]);

  return {
    modelOptions,
    // Before React Query starts fetching, isLoading can still be false while data is absent.
    isLoadingModels:
      enabled && (isLoadingOpenRouter || (openRouterModels === undefined && !catalogError)),
    isCatalogLoaded: enabled && openRouterModels !== undefined,
    defaultModel: defaultsData?.defaultModel,
  };
}
