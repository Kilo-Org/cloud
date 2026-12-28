import { z } from 'zod';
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

type ModelZdrRoutes = Map<string, 'zdr' | 'safety'>;
export type ZdrRoutes = Map<string, ModelZdrRoutes>;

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

function getEligibleRoutes(
  tags: readonly string[],
  cards: readonly OpenRouterModel[],
  zdr: ModelZdrRoutes | undefined
) {
  // A card may sample only the training route. Require a distinct live non-training sibling
  // before excluding it. Absence from the ZDR inventory alone says nothing about training.
  const training = new Set<string>();
  const nonTraining = new Set<string>();
  for (const { endpoint } of cards) {
    if (!endpoint?.provider_slug || endpoint.is_free) continue;
    const tag = routeKey(endpoint.provider_slug);
    if (!tags.includes(tag)) continue;
    if (endpoint.data_policy?.noTraining === false) training.add(tag);
    if (endpoint.data_policy?.noTraining === true) nonTraining.add(tag);
  }
  const remaining = tags.filter(tag => !training.has(tag));
  const restricted =
    training.size > 0 && remaining.some(tag => nonTraining.has(tag) || zdr?.has(tag));
  if (!restricted) return { restricted, tags, cards };

  return {
    restricted,
    tags: remaining,
    cards: cards.filter(
      ({ endpoint }) => !endpoint?.provider_slug || !training.has(routeKey(endpoint.provider_slug))
    ),
  };
}

/** Resolve the routing restriction and retention together for one provider and model variant. */
export function openRouterModelPolicy(
  id: string,
  cards: readonly OpenRouterModel[],
  provider: OpenRouterProvider,
  models: GatewayModelMap,
  zdrRoutes: ZdrRoutes | null
) {
  const endpoints = models[id]?.endpoints ?? [];
  const slug = normalizeInferenceProviderId(provider.slug);
  const tags = endpoints.flatMap(({ tag }) =>
    tag && normalizeInferenceProviderId(tag) === slug ? [routeKey(tag)] : []
  );
  const modelZdrRoutes = zdrRoutes?.get(routeKey(id));
  const eligible = getEligibleRoutes(tags, cards, modelZdrRoutes);

  // Denying training does not guarantee ZDR. Check every remaining route and card.
  const complete =
    zdrRoutes !== null && eligible.tags.length > 0 && endpoints.every(endpoint => endpoint.tag);
  const routesHaveZdr = complete
    ? eligible.tags.every(tag => modelZdrRoutes?.has(tag))
    : !eligible.restricted && provider.dataPolicy.zdr;
  const zdr =
    routesHaveZdr && !eligible.cards.some(card => card.endpoint?.data_policy?.zdr === false);
  const safety =
    eligible.cards.some(card => card.endpoint?.data_policy?.safetyRetention) ||
    (complete && eligible.tags.some(tag => modelZdrRoutes?.get(tag) === 'safety'));
  return {
    restricted: eligible.restricted,
    retention: { zdr, ...(zdr && safety && { safetyRetention: true }) },
  };
}
