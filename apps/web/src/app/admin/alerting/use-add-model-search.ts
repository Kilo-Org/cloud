'use client';

import { useMemo } from 'react';
import type { ModelOption } from '@/app/admin/alerting/types';
import { useOpenRouterModels } from '@/lib/hooks/use-openrouter-models';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';

type AddModelSearchResult = {
  models: ModelOption[];
  isLoading: boolean;
  error: unknown;
};

export function useAddModelSearch(search: string): AddModelSearchResult {
  const modelsQuery = useOpenRouterModels();

  const models = useMemo(() => {
    const list = modelsQuery.data?.data ?? [];
    const seen = new Set<string>();
    const mapped: ModelOption[] = [];
    for (const model of list) {
      const id = normalizeModelId(model.id);
      if (seen.has(id)) continue;
      seen.add(id);
      mapped.push({ openrouterId: id, name: modelNameWithRetirement(model) || id });
    }

    if (!search.trim()) return mapped;
    const normalizedSearch = search.toLowerCase();
    return mapped.filter(model => {
      const nameMatch = model.name.toLowerCase().includes(normalizedSearch);
      const idMatch = model.openrouterId.toLowerCase().includes(normalizedSearch);
      return nameMatch || idMatch;
    });
  }, [modelsQuery.data, search]);

  return { models, isLoading: modelsQuery.isLoading, error: modelsQuery.error };
}
