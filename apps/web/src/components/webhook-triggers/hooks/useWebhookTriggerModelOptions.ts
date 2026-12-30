import { useMemo } from 'react';
import { catalogModelToOption } from '@/components/shared/model-option';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';

const MODEL_CATALOG_CACHE_OPTIONS = {
  staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
  gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
};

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
