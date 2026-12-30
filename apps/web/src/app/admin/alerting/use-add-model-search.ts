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

type CatalogEntry = {
  option: ModelOption;
  nameLower: string;
  idLower: string;
};

type Catalog = {
  options: ModelOption[];
  entries: CatalogEntry[];
};

const EMPTY_CATALOG: Catalog = { options: [], entries: [] };

export function useAddModelSearch(search: string, enabled = true): AddModelSearchResult {
  const modelsQuery = useOpenRouterModels(enabled);

  const catalog = useMemo<Catalog>(() => {
    const list = modelsQuery.data?.data ?? [];
    if (list.length === 0) return EMPTY_CATALOG;

    const seen = new Set<string>();
    const options: ModelOption[] = [];
    const entries: CatalogEntry[] = [];
    for (const model of list) {
      const id = normalizeModelId(model.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const name = modelNameWithRetirement(model) || id;
      const option: ModelOption = { openrouterId: id, name };
      options.push(option);
      entries.push({ option, nameLower: name.toLowerCase(), idLower: id.toLowerCase() });
    }
    return { options, entries };
  }, [modelsQuery.data]);

  const models = useMemo(() => {
    if (!search.trim()) return catalog.options;
    const normalizedSearch = search.toLowerCase();
    return catalog.entries
      .filter(
        entry =>
          entry.nameLower.includes(normalizedSearch) || entry.idLower.includes(normalizedSearch)
      )
      .map(entry => entry.option);
  }, [catalog, search]);

  return { models, isLoading: modelsQuery.isLoading, error: modelsQuery.error };
}
