import {
  CustomPricingConfigSchema,
  LatestAliasTargetsConfigSchema,
} from '@kilocode/db/schema-types';
import { isBuiltInFreeModelId } from './kilo-model-id';

/** Read the pool's pins and free models from the same database snapshot on both dispatch paths. */
export function storedAliasTargets(config: unknown, freeModels: unknown): Map<string, string> {
  const parsed = LatestAliasTargetsConfigSchema.safeParse(config);
  if (!parsed.success) return new Map();
  // Custom pricing only accepts concrete model ids, never aliases.
  const free = new Set(CustomPricingConfigSchema.shape.free_models.safeParse(freeModels).data);
  const targets = new Map<string, string>();
  for (const { alias, target } of parsed.data.aliases) {
    if (
      isBuiltInFreeModelId(alias) &&
      !isBuiltInFreeModelId(target) &&
      !free.has(target.toLowerCase())
    )
      continue;
    targets.set(alias, target);
  }
  return targets;
}
