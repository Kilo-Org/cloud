import { useMemo } from 'react';
import { catalogModelToOption } from '@/components/shared/model-option';
import { MODEL_CATALOG_CACHE_OPTIONS } from '@/lib/cloud-agent/constants';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';

export function useWebhookTriggerModelOptions(organizationId?: string, enabled = true) {
  const { data, isLoading } = useModelSelectorList(
    organizationId,
    enabled,
    'shared_services',
    MODEL_CATALOG_CACHE_OPTIONS
  );
  const modelOptions = useMemo(() => (data?.data || []).map(catalogModelToOption), [data?.data]);
  return { modelOptions, isLoading };
}
