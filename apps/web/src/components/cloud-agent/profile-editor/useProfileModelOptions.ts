import { useMemo } from 'react';
import { catalogModelToOption } from '@/components/shared/model-option';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';

export function useProfileModelOptions(organizationId: string | undefined) {
  const { data: modelsData } = useModelSelectorList(organizationId);
  const options = useMemo(() => (modelsData?.data ?? []).map(catalogModelToOption), [modelsData]);
  return { modelsData, modelOptions: options };
}
