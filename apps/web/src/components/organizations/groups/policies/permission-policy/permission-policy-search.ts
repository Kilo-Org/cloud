export type ModelSearchEntry<Model> = { model: Model; haystack: string };

export function buildModelSearchIndex<Model extends { id: string; name: string }>(
  models: readonly Model[]
): ModelSearchEntry<Model>[] {
  return models.map(model => ({
    model,
    haystack: `${model.name} ${model.id}`.toLowerCase(),
  }));
}

export function filterModelSearchIndex<Model>(
  catalog: readonly ModelSearchEntry<Model>[],
  terms: readonly string[],
  models: readonly Model[]
): readonly Model[] {
  if (terms.length === 0) return models;
  return catalog
    .filter(({ haystack }) => terms.every(term => haystack.includes(term)))
    .map(({ model }) => model);
}
