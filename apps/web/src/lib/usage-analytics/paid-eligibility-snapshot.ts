import 'server-only';

import * as z from 'zod';
import { eq } from 'drizzle-orm';
import { ai_gateway_config, custom_llm2, modelStats } from '@kilocode/db/schema';
import {
  ByokOnlyProvidersConfigSchema,
  CustomLlmDefinitionSchema,
  CustomPricingConfigSchema,
  EndpointPricingSchema,
  GatewayModelListConfigSchema,
  LatestAliasTargetsConfigSchema,
  ModelSchema,
  VercelModelIdOverridesConfigSchema,
} from '@kilocode/db/schema-types';
import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import { unprefixKiloGatewayModelId } from '@kilocode/worker-utils/kilo-model-id';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { GatewayRoutingConfigSchema } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { matchesFreeModelIdRules } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { textPricingRates } from '@kilocode/web-shared/lib/ai-gateway/text-pricing-rates';
import { resolveByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  openRouterGatewayModelsSource,
  readStoredGatewayModelRows,
  vercelGatewayModelsSource,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { getWorstCaseModelPricing } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
import {
  normalizeInferenceProviderId,
  normalizeVercelInferenceProviderIdForRouting,
  openRouterToVercelInferenceProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  mapResolvedModelIdToVercel,
  mapVercelModelIdToOpenRouter,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { lookupModelWithKiloGatewayFallback } from '@kilocode/web-shared/lib/model-stats/model-id-lookup';

export type PaidEligibility = {
  models: ReadonlySet<string>;
  /** Vercel served id to eligible model, from the same observation. */
  vercelServedIds: ReadonlyMap<string, string>;
};

type Gateway = 'openrouter' | 'vercel';

const idSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9./:~_-]+$/)
  .refine(id => !id.split('/').some(segment => segment === '.' || segment === '..'));
const price = z
  .string()
  .regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i)
  .refine(value => Number.isFinite(Number(value)) && Number(value) >= 0);
const optionalPrice = price.optional();
const tiers = z.array(z.object({ cost: price })).optional();

// The picker schemas deliberately catch malformed optional fields. Here those fields can change
// membership or paid status, so a parse omission must invalidate the entire observation.
const pricingSchema = EndpointPricingSchema.extend({
  prompt: price,
  completion: price,
  request: optionalPrice,
  image: optionalPrice,
  web_search: optionalPrice,
  internal_reasoning: optionalPrice,
  input_cache_read: optionalPrice,
  input_cache_write: optionalPrice,
  discount: z.number().finite().min(0).max(1).optional(),
  prompt_tiers: tiers,
  completion_tiers: tiers,
  input_cache_read_tiers: tiers,
  input_cache_write_tiers: tiers,
  overrides: z
    .array(
      z.object({
        min_prompt_tokens: z.number().finite().nonnegative().optional(),
        prompt: optionalPrice,
        completion: optionalPrice,
        input_cache_read: optionalPrice,
        input_cache_write: optionalPrice,
      })
    )
    .optional(),
  peak_pricing: z.object({ multiplier: z.number().finite().positive() }).optional(),
});

const openRouterModelsSchema = z.object({
  data: z.array(
    z.object({
      id: idSchema,
      architecture: z.object({ output_modalities: z.array(z.string()) }),
      alias_target: z.object({ slug: idSchema }).optional(),
    })
  ),
});
const vercelModelsSchema = z.object({
  data: z.array(
    z.object({
      id: idSchema,
      type: z.string().refine(value => ModelSchema.shape.type.parse(value) !== undefined),
      modalities: z.object({ input: z.array(z.string()), output: z.array(z.string()) }).optional(),
    })
  ),
});
const endpointSchema = z.object({
  tag: z.string().optional(),
  provider_name: z.string().optional(),
  pricing: pricingSchema.optional(),
});
// A relevant model without an endpoints row has not been synced yet: null fails, never an empty
// route list.
const storedEndpointsSchema = z.union([
  z.strictObject({ status: z.literal(404) }),
  z.strictObject({ endpoints: z.array(endpointSchema) }),
]);
const policySchema = z.object({
  config: z.object({
    custom_pricing: CustomPricingConfigSchema.nullable(),
    unavailable_models: GatewayModelListConfigSchema.nullable(),
    vercel_model_id_overrides: VercelModelIdOverridesConfigSchema.nullable(),
    latest_alias_targets: LatestAliasTargetsConfigSchema.nullable(),
    byok_only_providers: ByokOnlyProvidersConfigSchema.nullable(),
    config: GatewayRoutingConfigSchema,
  }),
  customModels: z.array(z.object({ public_id: idSchema, definition: z.unknown() })),
  stats: z.array(z.object({ openrouterId: idSchema, isStealth: z.boolean() })),
});

type Endpoint = z.infer<typeof endpointSchema>;
type CustomDefinition = z.infer<typeof CustomLlmDefinitionSchema>;
type CatalogModel = {
  id: string;
  architecture?: { output_modalities: string[] };
  alias_target?: { slug: string };
  type?: string;
  modalities?: { output: string[] };
};
type JoinedModel = { model: CatalogModel; relevant: boolean; endpoints: Endpoint[] };
type Catalog = Record<Gateway, ReadonlyMap<string, JoinedModel>>;
type Policy = ReturnType<typeof parsePolicy>;
type Ownership = {
  eligible: Set<string>;
  vercelOwners: Map<string, string>;
  vercelReached: Set<string>;
};

function readPolicyRows() {
  return readDb.transaction(
    async tx => {
      const [config] = await tx
        .select({
          config: ai_gateway_config.config,
          custom_pricing: ai_gateway_config.custom_pricing,
          unavailable_models: ai_gateway_config.unavailable_models,
          vercel_model_id_overrides: ai_gateway_config.vercel_model_id_overrides,
          latest_alias_targets: ai_gateway_config.latest_alias_targets,
          byok_only_providers: ai_gateway_config.byok_only_providers,
        })
        .from(ai_gateway_config)
        .where(eq(ai_gateway_config.id, 1));
      const customModels = await tx
        .select({ public_id: custom_llm2.public_id, definition: custom_llm2.definition })
        .from(custom_llm2);
      const stats = await tx
        .select({ openrouterId: modelStats.openrouterId, isStealth: modelStats.isStealth })
        .from(modelStats);
      // A missing singleton is an unavailable source, not a certificate of empty configuration.
      return { config, customModels, stats };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

/** One gateway's stored list joined with every listed model's stored endpoints. */
function joinStoredModels(
  gateway: Gateway,
  rows: Awaited<ReturnType<typeof readStoredGatewayModelRows>>
): Map<string, JoinedModel> {
  if (!rows) throw new Error('Gateway models are not stored');
  const models: CatalogModel[] =
    gateway === 'openrouter'
      ? openRouterModelsSchema.parse(rows.models).data
      : vercelModelsSchema.parse(rows.models).data;
  const lowerIds = new Set<string>();
  const joined = new Map<string, JoinedModel>();
  models.forEach((model, index) => {
    if (lowerIds.has(model.id.toLowerCase())) throw new Error('Ambiguous identity');
    lowerIds.add(model.id.toLowerCase());
    const relevant =
      gateway === 'openrouter'
        ? model.architecture?.output_modalities.includes('text') === true
        : model.type === 'language';
    const row = rows.endpoints[index] ?? null;
    // A model that cannot count needs no synced row, but a stored row must still be well formed.
    if (row === null && !relevant) {
      joined.set(model.id, { model, relevant, endpoints: [] });
      return;
    }
    const stored = storedEndpointsSchema.parse(row);
    const endpoints = 'status' in stored ? [] : stored.endpoints;
    if (relevant && gateway === 'vercel' && !model.modalities?.output.includes('text')) {
      throw new Error('Missing modalities');
    }
    if (relevant && endpoints.some(endpoint => !endpoint.pricing)) {
      throw new Error('Unpriced route');
    }
    joined.set(model.id, { model, relevant, endpoints });
  });
  return joined;
}

async function readObservation(): Promise<{ policy: Policy; catalog: Catalog }> {
  const [policy, openRouter, vercel] = await Promise.all([
    readPolicyRows(),
    readStoredGatewayModelRows(OPENROUTER, openRouterGatewayModelsSource, readDb),
    readStoredGatewayModelRows(VERCEL_AI_GATEWAY, vercelGatewayModelsSource, readDb),
  ]);
  return {
    policy: parsePolicy(policy),
    catalog: {
      openrouter: joinStoredModels('openrouter', openRouter),
      vercel: joinStoredModels('vercel', vercel),
    },
  };
}

function parsePolicy(raw: unknown) {
  const { config, customModels, stats } = policySchema.parse(raw);
  const custom = new Map<string, { id: string; definition: CustomDefinition }>();
  for (const row of customModels) {
    if (
      typeof row.definition === 'object' &&
      row.definition !== null &&
      'is_enabled' in row.definition &&
      row.definition.is_enabled === false
    )
      continue;
    const definition = CustomLlmDefinitionSchema.parse(row.definition);
    const id = row.public_id.toLowerCase();
    if (custom.has(id)) throw new Error('Ambiguous custom model');
    custom.set(id, { id: row.public_id, definition });
  }
  return {
    free: new Set(config.custom_pricing?.free_models ?? []),
    unavailable: new Set(config.unavailable_models?.models ?? []),
    // The write schema stores the list lowercase; catalog ids may be mixed-case.
    optOut: new Set(config.config.vercel_routing_opt_out_models.map(id => id.toLowerCase())),
    byokOnly: config.byok_only_providers ?? { rules: [] },
    overrides: new Map(
      (config.vercel_model_id_overrides?.overrides ?? []).map(row => [
        row.openrouter_model_id,
        row.vercel_model_id,
      ])
    ),
    aliases: new Map(
      (config.latest_alias_targets?.aliases ?? []).map(row => [row.alias, row.target])
    ),
    stats: new Map(stats.map(row => [row.openrouterId, row.isStealth])),
    custom,
  };
}

function hasPaidPrice(pricing: NonNullable<Endpoint['pricing']>): boolean {
  const { inputRate, outputRate, requestCost } = textPricingRates(
    getWorstCaseModelPricing(pricing)
  );
  // Finite parts can still sum past the largest double.
  if (![inputRate, outputRate, requestCost].every(Number.isFinite)) {
    throw new Error('Invalid pricing');
  }
  return inputRate > 0 || outputRate > 0 || requestCost > 0;
}

function hasPaidCustomPricing(definition: CustomDefinition | undefined): boolean {
  return (
    definition?.pricing?.some(tier =>
      Object.values(tier.pricing).some(rate => rate !== null && rate > 0)
    ) ?? false
  );
}

/** Whether `id` is reachable through `joined`'s endpoints, and paid on any of them. */
function routeFor(policy: Policy, gateway: Gateway, joined: JoinedModel | undefined, id: string) {
  // Kilo-wide availability includes paid enterprise callers. Only a rule that applies even to them
  // can make a provider universally BYOK-only for this population.
  const blockedIds = new Set(
    resolveByokOnlyProviders(policy.byokOnly, id, true).map(provider =>
      gateway === 'vercel'
        ? openRouterToVercelInferenceProviderId(provider)
        : normalizeInferenceProviderId(provider)
    )
  );
  const endpoints = joined?.relevant
    ? joined.endpoints.filter(endpoint => {
        if (blockedIds.size === 0) return true;
        const provider =
          gateway === 'vercel' ? (endpoint.provider_name ?? endpoint.tag) : endpoint.tag;
        if (!provider) throw new Error('Unknown provider for BYOK policy');
        const normalized =
          gateway === 'vercel'
            ? normalizeVercelInferenceProviderIdForRouting(provider)
            : normalizeInferenceProviderId(provider);
        return !blockedIds.has(normalized);
      })
    : [];
  return {
    available: endpoints.length > 0,
    // Price every route, so an invalid one cannot hide behind an earlier paid one.
    paid: endpoints
      .map(endpoint => endpoint.pricing !== undefined && hasPaidPrice(endpoint.pricing))
      .includes(true),
  };
}

function isExcluded(policy: Policy, id: string): boolean {
  const bare = unprefixKiloGatewayModelId(id) ?? id;
  return (
    isVirtualAutoModelId(bare) ||
    matchesFreeModelIdRules(bare.toLowerCase()) ||
    [id.toLowerCase(), bare.toLowerCase()].some(
      candidate => policy.free.has(candidate) || policy.unavailable.has(candidate)
    ) ||
    id.endsWith(':batch')
  );
}

function addIfEligible(policy: Policy, ownership: Ownership, id: string, paid: boolean) {
  if (!paid || isExcluded(policy, id)) return;
  const isStealth = lookupModelWithKiloGatewayFallback(id, key => policy.stats.get(key));
  // Absence cannot certify non-stealth. Unlike the picker, this refuses unknown metadata.
  if (isStealth === undefined) throw new Error('Missing stealth metadata');
  if (!isStealth) ownership.eligible.add(id);
}

function ownOpenRouterModels(policy: Policy, catalog: Catalog, ownership: Ownership) {
  for (const [id, joined] of catalog.openrouter) {
    if (id.startsWith('~')) {
      const target = policy.aliases.get(id) ?? joined.model.alias_target?.slug;
      if (!target || target.startsWith('~') || !catalog.openrouter.has(target))
        throw new Error('Unresolved alias');
      continue; // Rank the concrete served target exactly once.
    }
    const custom = policy.custom.get(id.toLowerCase())?.definition;
    if (custom && !custom.partner) continue;
    const optedOut = policy.optOut.has(id.toLowerCase());
    const route = routeFor(policy, 'openrouter', joined, id);
    const vercelId = mapResolvedModelIdToVercel(id, policy.overrides);
    const vercelRoute = routeFor(policy, 'vercel', catalog.vercel.get(vercelId), id);
    if (vercelRoute.available) ownership.vercelReached.add(vercelId);
    if (vercelRoute.available && !optedOut && !isExcluded(policy, id)) {
      const previous = ownership.vercelOwners.get(vercelId);
      if (previous && previous !== id) throw new Error('Ambiguous Vercel identity');
      ownership.vercelOwners.set(vercelId, id);
    }
    if (!route.available && !(vercelRoute.available && !optedOut) && !custom?.partner) continue;
    const paid = route.paid || (!optedOut && vercelRoute.paid) || hasPaidCustomPricing(custom);
    addIfEligible(policy, ownership, id, paid);
  }
}

function ownVercelOnlyModels(policy: Policy, catalog: Catalog, ownership: Ownership) {
  const overridden = new Set<string>();
  for (const target of policy.overrides.values()) {
    if (catalog.vercel.get(target)?.relevant && overridden.has(target))
      throw new Error('Ambiguous Vercel overrides');
    overridden.add(target);
  }
  for (const [vercelId, joined] of catalog.vercel) {
    // Only a relevant model can enter the population, so only it must have a valid identity.
    if (!joined.relevant || ownership.vercelReached.has(vercelId)) continue;
    const id = mapVercelModelIdToOpenRouter(vercelId, policy.overrides);
    if (
      !id ||
      id !== id.toLowerCase() ||
      mapResolvedModelIdToVercel(id, policy.overrides) !== vercelId
    )
      throw new Error('Unresolved Vercel identity');
    if (policy.optOut.has(id) || policy.custom.has(id)) continue;
    const route = routeFor(policy, 'vercel', joined, id);
    if (!route.available) continue;
    ownership.vercelOwners.set(vercelId, id);
    addIfEligible(policy, ownership, id, route.paid);
  }
}

function ownPublicCustomModels(policy: Policy, ownership: Ownership) {
  for (const { id, definition } of policy.custom.values()) {
    // Partners do not own their catalog id. An organization- or group-granted model's id is
    // tenant data and others cannot use it.
    if (definition.partner || !definition.public) continue;
    addIfEligible(policy, ownership, id, hasPaidCustomPricing(definition));
  }
}

function certify(ownership: Ownership): PaidEligibility {
  return {
    models: ownership.eligible,
    vercelServedIds: new Map(
      [...ownership.vercelOwners].filter(
        ([servedModel, model]) => ownership.eligible.has(model) && servedModel !== model
      )
    ),
  };
}

/**
 * The currently eligible public paid models, read from the stored gateway metadata
 * (`ai_gateway_metadata_cache`), gateway policy, custom models and model stats. Freshness follows
 * the provider sync that stores the metadata; this read makes no upstream request.
 *
 * Excludes free, configured-free, unavailable, virtual, `:batch` and stealth models, and rejects
 * when a paid model that is not excluded has no stealth metadata. A custom model counts only with
 * `public`, never through organization or group grants alone. A complete empty population is
 * meaningful. A missing stored row, a malformed row, a partial join, a price whose computed rate
 * is not finite or an ambiguous identity rejects with one payload-free error, never a smaller
 * population. A model that cannot count (a non-text OpenRouter model or a non-language Vercel
 * model) may lack an endpoints row; a relevant model may not. Benchmark coverage, org policy and organization usage exclusions do
 * not define this population.
 */
export async function readPaidEligibilitySnapshot(): Promise<PaidEligibility> {
  try {
    const { policy, catalog } = await readObservation();
    const ownership: Ownership = {
      eligible: new Set(),
      vercelOwners: new Map(),
      vercelReached: new Set(),
    };
    ownOpenRouterModels(policy, catalog, ownership);
    ownVercelOnlyModels(policy, catalog, ownership);
    ownPublicCustomModels(policy, ownership);
    return certify(ownership);
  } catch {
    // Never expose provider or database errors, which may contain credentials or request headers.
    throw new Error('Paid eligibility unavailable');
  }
}
