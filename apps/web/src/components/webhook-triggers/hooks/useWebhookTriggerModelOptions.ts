import { useMemo } from 'react';
import { catalogModelToOption } from '@/components/shared/model-option';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';

export function useWebhookTriggerModelOptions(organizationId?: string, enabled = true) {
  const { data, isLoading } = useModelSelectorList(organizationId, enabled, 'shared_services');
  const modelOptions = useMemo(() => (data?.data || []).map(catalogModelToOption), [data?.data]);
  return { modelOptions, isLoading };
}
