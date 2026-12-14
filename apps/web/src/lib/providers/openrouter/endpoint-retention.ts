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

/** The provider card samples one route, sometimes a private ZDR route. Check every public tag
 * for this exact model and provider before overriding a more restrictive provider default. */
export function openRouterRetention(
  model: OpenRouterModel,
  provider: OpenRouterProvider,
  models: GatewayModelMap,
  zdrRoutes: ZdrRoutes | null
) {
  const policy = model.endpoint?.data_policy;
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
      matched = true;
      const retention = routes?.get(routeKey(tag));
      if (!retention) return { retainsPrompts: true };
      safety ||= retention === 'safety';
    }
  }
  if (!matched && provider.dataPolicy.retainsPrompts) return { retainsPrompts: true };
  return { retainsPrompts: false, ...(safety && { safetyRetention: true }) };
}
