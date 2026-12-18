import { z } from 'zod';
import { getSnapshotModelVariantId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  assertMinimumCount,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { ATTRIBUTION_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/attribution-headers';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { OpenRouterModel, OpenRouterProvider } from '@kilocode/db/schema-types';

const ZdrEndpoints = z.object({ data: z.array(z.unknown()) });
const ZdrEndpoint = z.object({
  model_id: z.string().trim().min(1),
  tag: z.string().trim().min(1),
  safety_retention: z.boolean(),
});

// Unlike provider matching, keep the entire tag (including region and tier) and model variant.
function routeKey(value: string) {
  return value.trim().toLowerCase();
}

export type ZdrRoutes = Map<string, Map<string, 'zdr' | 'safety'>>;

type MixedRoutes = {
  excludedTags: Set<string>;
  retainsPrompts: boolean;
  safetyRetention: boolean;
};

/** A provider card can sample just the training endpoint. Match its full tag against the
 * public inventory and require a distinct, verified non-training sibling. Absence from the
 * ZDR list alone says nothing about training. */
export function mixedTrainingModels(
  provider: OpenRouterProvider,
  cards: readonly OpenRouterModel[],
  models: GatewayModelMap,
  zdrRoutes: ZdrRoutes | null
): Map<string, MixedRoutes> {
  const mixed = new Map<string, MixedRoutes>();
  const policies = new Map<string, Map<string, boolean>>();
  for (const card of cards) {
    const endpoint = card.endpoint;
    if (!endpoint?.provider_slug || endpoint.is_free) continue;
    const tag = routeKey(endpoint.provider_slug);
    if (normalizeInferenceProviderId(tag) !== normalizeInferenceProviderId(provider.slug)) continue;
    const id = getSnapshotModelVariantId(card);
    const routes = policies.get(id) ?? new Map<string, boolean>();
    const training = endpoint.data_policy?.training;
    if (training === undefined) continue;
    routes.set(tag, training || routes.get(tag) === true);
    policies.set(id, routes);
  }
  for (const [id, policiesByTag] of policies) {
    const verified = zdrRoutes?.get(routeKey(id));
    const excludedTags = new Set<string>();
    let nonTraining = false;
    for (const { tag } of models[id]?.endpoints ?? []) {
      if (!tag || normalizeInferenceProviderId(tag) !== normalizeInferenceProviderId(provider.slug))
        continue;
      const key = routeKey(tag);
      const training = policiesByTag.get(key);
      if (training === true) excludedTags.add(key);
      else if (training === false || verified?.has(key)) nonTraining = true;
    }
    if (excludedTags.size && nonTraining) {
      mixed.set(id, { excludedTags, retainsPrompts: false, safetyRetention: false });
    }
  }
  // A single listing survives deduplication. Keep warnings from every card still reachable
  // under data_collection: deny, regardless of which card was sampled last.
  for (const card of cards) {
    const routes = mixed.get(getSnapshotModelVariantId(card));
    const tag = card.endpoint?.provider_slug;
    if (!routes || (tag && routes.excludedTags.has(routeKey(tag)))) continue;
    routes.retainsPrompts ||= card.endpoint?.data_policy?.retainsPrompts === true;
    routes.safetyRetention ||= card.endpoint?.data_policy?.safetyRetention === true;
  }
  return mixed;
}

export const openRouterZdrSource: MetadataSource<ZdrRoutes> = {
  url: 'https://openrouter.ai/api/v1/endpoints/zdr',
  headers: () => ATTRIBUTION_HEADERS,
  parse(raw) {
    const routes: ZdrRoutes = new Map();
    for (const entry of ZdrEndpoints.parse(raw).data) {
      const parsed = ZdrEndpoint.safeParse(entry);
      if (!parsed.success) continue;
      const id = routeKey(parsed.data.model_id);
      const tag = routeKey(parsed.data.tag);
      const model = routes.get(id) ?? new Map<string, 'zdr' | 'safety'>();
      if (parsed.data.safety_retention || !model.has(tag)) {
        model.set(tag, parsed.data.safety_retention ? 'safety' : 'zdr');
      }
      routes.set(id, model);
    }
    assertMinimumCount(openRouterZdrSource.url, routes.size, 100);
    return routes;
  },
};

/** The provider card samples one route, sometimes a private ZDR route. Check every eligible tag
 * for this exact model and provider before overriding a more restrictive provider default. */
export function openRouterRetention(
  model: OpenRouterModel,
  provider: OpenRouterProvider,
  models: GatewayModelMap,
  zdrRoutes: ZdrRoutes | null,
  mixed?: MixedRoutes
) {
  const policy = mixed ?? model.endpoint?.data_policy;
  if (policy?.retainsPrompts) return { retainsPrompts: true };

  const id = getSnapshotModelVariantId(model);
  const endpoints = models[id]?.endpoints;
  let safety = policy?.safetyRetention === true;
  let matched = false;
  if (zdrRoutes && endpoints && endpoints.every(endpoint => endpoint.tag)) {
    const routes = zdrRoutes.get(routeKey(id));
    for (const { tag } of endpoints) {
      if (!tag || normalizeInferenceProviderId(tag) !== normalizeInferenceProviderId(provider.slug))
        continue;
      const key = routeKey(tag);
      if (mixed?.excludedTags.has(key)) continue;
      matched = true;
      const retention = routes?.get(key);
      if (!retention) return { retainsPrompts: true };
      safety ||= retention === 'safety';
    }
  }
  if (!matched && (mixed || provider.dataPolicy.retainsPrompts)) return { retainsPrompts: true };
  return { retainsPrompts: false, ...(safety && { safetyRetention: true }) };
}
