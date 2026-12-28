import type { ModelOption } from '@/components/shared/model-option';

/**
 * Keeps the selected model visible when the catalog does not offer it, for example because it was
 * retired. An empty catalog failed to load, so it says nothing about availability.
 */
export function withSelectedModel(models: ModelOption[], selectedModel: string): ModelOption[] {
  if (!selectedModel || models.some(model => model.id === selectedModel)) return models;
  return [
    { id: selectedModel, name: selectedModel, ...(models.length > 0 && { unavailable: true }) },
    ...models,
  ];
}
