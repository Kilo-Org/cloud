const VARIANT_LABELS: Record<string, string> = { xhigh: 'Extra High' };

/** Human-readable label for a variant name. */
export function thinkingEffortLabel(variant: string): string {
  return VARIANT_LABELS[variant] ?? variant.charAt(0).toUpperCase() + variant.slice(1);
}

export type ModelVariantSource = {
  id: string;
  variants?: readonly string[] | undefined;
};

/**
 * Variants offered by the model in the catalog; [] when the model is absent or
 * lists none. Callers rendering a picker use this to show only valid options.
 */
export function getModelVariants(
  modelOptions: readonly ModelVariantSource[],
  modelSlug: string | null | undefined
): readonly string[] {
  if (!modelSlug) return [];
  return modelOptions.find(model => model.id === modelSlug)?.variants ?? [];
}

/**
 * Resolve a stored thinking effort against the model catalog.
 *
 * Until the catalog has loaded (loading or failed), the stored effort is
 * preserved so saved selections survive an unavailable catalog. Once the
 * catalog is loaded, an effort absent from the effective model's variants (or
 * whose model is absent) is pruned to null.
 */
export function resolveThinkingEffort(params: {
  thinkingEffort: string | null | undefined;
  modelSlug: string | null | undefined;
  modelOptions: readonly ModelVariantSource[];
  catalogLoaded: boolean;
}): string | null {
  const effort = params.thinkingEffort || null;
  if (!effort || !params.catalogLoaded) return effort;
  return getModelVariants(params.modelOptions, params.modelSlug).includes(effort) ? effort : null;
}
