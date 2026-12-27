import { REASONING_EFFORTS } from '@kilocode/app-shared/model-variants';
import * as z from 'zod';
import { ALIAS_MODEL_PREFIX } from './virtual-auto-model';

// These are the reasoning controls supported by the Kilo catalog's OpenCode variants, taken
// from the canonical shared vocabulary so the benchmark catalog cannot drift from it.
export const BenchmarkCatalogVariantsSchema = z.record(
  z.string().trim().min(1),
  z.looseObject({
    reasoning: z
      .looseObject({
        enabled: z.boolean().optional(),
        effort: z.enum(REASONING_EFFORTS).optional(),
      })
      .optional(),
  })
);

export function getReasoningVariantKeys(
  variants: z.infer<typeof BenchmarkCatalogVariantsSchema> | undefined
): string[] {
  return Object.entries(variants ?? {})
    .filter(
      ([, variant]) =>
        variant.reasoning?.enabled !== undefined || variant.reasoning?.effort !== undefined
    )
    .map(([key]) => key);
}

/** Minimal catalog entry shape needed to resolve an alias to its concrete model. */
export type BenchmarkCatalogAliasModel = {
  id: string;
  alias_target?: unknown;
};

/**
 * Resolve a catalog id to its concrete (non-`~`) model. Aliases resolve only
 * through a non-blank string target that exists as another concrete entry, so
 * malformed, blank, dangling, and alias-to-alias targets return undefined.
 */
export function resolveConcreteCatalogModel<T extends BenchmarkCatalogAliasModel>(
  modelId: string,
  modelsById: ReadonlyMap<string, T>
): T | undefined {
  const selected = modelsById.get(modelId);
  if (!selected) return undefined;
  if (!selected.id.startsWith(ALIAS_MODEL_PREFIX)) return selected;
  const target = selected.alias_target;
  if (typeof target !== 'string') return undefined;
  const trimmed = target.trim();
  if (trimmed.length === 0) return undefined;
  const resolved = modelsById.get(trimmed);
  return resolved && !resolved.id.startsWith(ALIAS_MODEL_PREFIX) ? resolved : undefined;
}

/** Variant keys to benchmark efforts: the keys themselves, or [null] for the default effort. */
export function benchmarkEffortsForVariantKeys(variantKeys: readonly string[]): (string | null)[] {
  const keys = variantKeys.filter(key => key.trim().length > 0);
  return keys.length > 0 ? [...keys] : [null];
}

/** Variant model shape needed to derive benchmark efforts from its OpenCode variants. */
export type BenchmarkEffortVariantModel = {
  opencode?: { variants?: z.infer<typeof BenchmarkCatalogVariantsSchema> } | null;
};

/** Current catalog reasoning variants for a concrete catalog model, or [null]. */
export function getBenchmarkEffortVariants(
  model: BenchmarkEffortVariantModel | undefined
): (string | null)[] {
  return benchmarkEffortsForVariantKeys(getReasoningVariantKeys(model?.opencode?.variants));
}
