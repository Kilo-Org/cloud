type SortableModel = { modelId: string; modelName: string; preferredIndex: number | undefined };

/** Recommended models in their curated order, then the rest by name. */
export function compareModelRows(a: SortableModel, b: SortableModel): number {
  if (a.preferredIndex !== undefined || b.preferredIndex !== undefined) {
    return (a.preferredIndex ?? Infinity) - (b.preferredIndex ?? Infinity);
  }
  return (
    a.modelName.trim().localeCompare(b.modelName.trim(), 'en', {
      numeric: true,
      sensitivity: 'base',
    }) || a.modelId.localeCompare(b.modelId)
  );
}
