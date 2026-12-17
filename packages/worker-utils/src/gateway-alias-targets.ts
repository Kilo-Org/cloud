import type { AutoRoutingCustomRouterEntry } from '@kilocode/db/schema';
import { LatestAliasTargetsConfigSchema } from '@kilocode/db/schema-types';

// OpenRouter's target slug can omit the variant (:free, :tee, etc.). Let it resolve those ids.
export function canPinAlias(alias: string): boolean {
  return alias.startsWith('~') && !alias.includes(':');
}

/** Pool pins live independently of the gateway mapping and can outlast its removal. */
export function withoutVariantServingPin(
  entry: AutoRoutingCustomRouterEntry
): AutoRoutingCustomRouterEntry {
  if (
    entry.kind !== 'gateway' ||
    !('servingPin' in entry) ||
    !entry.model.startsWith('~') ||
    canPinAlias(entry.model)
  ) {
    return entry;
  }
  const { servingPin: _ignored, ...unpinned } = entry;
  return unpinned;
}

/** Both pool readers must ignore old variant pins even before provider sync removes them. */
export function storedAliasTargets(config: unknown): Map<string, string> {
  const parsed = LatestAliasTargetsConfigSchema.safeParse(config);
  if (!parsed.success) return new Map();
  const targets = new Map<string, string>();
  for (const { alias, target } of parsed.data.aliases) {
    if (canPinAlias(alias)) targets.set(alias, target);
  }
  return targets;
}
