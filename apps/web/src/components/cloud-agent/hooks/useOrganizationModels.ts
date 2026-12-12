import { getModelVariantKeys } from '@kilocode/app-shared/model-variants';
import { useMemo } from 'react';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import { useOrganizationDefaults } from '@/app/api/organizations/hooks';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import type { OrganizationModelAudience } from '@kilocode/app-shared/organizations';

type UseOrganizationModelsReturn = {
  modelOptions: ModelOption[];
  isLoadingModels: boolean;
  defaultModel: string | undefined;
};

/**
 * If organizationId is provided, the models API applies org access policy.
 *
 * @param audience - Who runs the selected model; see {@link OrganizationModelAudience}
 */
export function useOrganizationModels(
  organizationId?: string,
  audience: OrganizationModelAudience = 'member'
): UseOrganizationModelsReturn {
  const { data: openRouterModels, isLoading: isLoadingOpenRouter } = useModelSelectorList(
    organizationId,
    true,
    audience
  );

  const { data: defaultsData } = useOrganizationDefaults(organizationId);

  const modelOptions = useMemo<ModelOption[]>(() => {
    return (
      openRouterModels?.data.map(model => ({
        id: model.id,
        name: modelNameWithRetirement(model),
        isFree: model.isFree,
        mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
        hasUserByokAvailable: model.hasUserByokAvailable,
        variants: getModelVariantKeys(model.opencode, model.id),
      })) ?? []
    );
  }, [openRouterModels]);

  return {
    modelOptions,
    isLoadingModels: isLoadingOpenRouter,
    defaultModel: defaultsData?.defaultModel,
  };
}
