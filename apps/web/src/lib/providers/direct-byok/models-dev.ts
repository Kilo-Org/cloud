import * as z from 'zod';
import type {
  DirectByokModel,
  DirectByokModelFlag,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import {
  ModelPricingSchema,
  ModelTokenRatesSchema,
  ReasoningOptionSchema,
  type DirectByokModelEndpoint,
  type ModelPricing,
  type ReasoningOption,
} from '@kilocode/db/schema-types';
import { toLegacyVariants } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-variants';
import {
  assertMinimumCount,
  getMetadata,
  readStoredMetadata,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { modelsDevV2Pricing } from './models-dev-v2-pricing';
import inclusiveTiers from './models-dev-inclusive-tiers.json';

export const ModalitySchema = z
  .enum(['text', 'image', 'video', 'pdf', 'audio', 'unknown'])
  .catch('unknown');

const modelsDevPricing = ModelTokenRatesSchema.extend({
  tiers: z
    .array(
      ModelTokenRatesSchema.extend({
        tier: z.object({ type: z.literal('context'), size: z.number().int().positive() }),
      })
    )
    .optional(),
  context_over_200k: ModelTokenRatesSchema.optional().catch(undefined),
});

// models.dev's toCostV2 defaults to `context > size`. The reverse projection loses the
// operator, so a new or changed inclusive tier can be off by one without usable v2 data.
// To refresh models-dev-inclusive-tiers.json, review the output of:
// curl -fsSL https://models.dev/experimental/v2.0/api.json |
// jq -e '[to_entries[] | .key as $p | .value.models[] | .id as $m | .cost.text |
//   (.input,.output).overrides[]? | (.when // {}) | select(keys == ["context"] and .context.gte != null) |
//   "\($p)/\($m):\(.context.gte)"] | unique | select(length > 0)'
const inclusiveStarts = new Set(inclusiveTiers);

function modelsDevV1Pricing(providerId: string, { id, cost }: ModelsDevModel) {
  if (!cost) return undefined;
  const { tiers, context_over_200k, ...base } = cost;
  // The legacy field can mirror a tier whose actual threshold isn't 200k.
  const longer = tiers?.length
    ? tiers
        .map(({ tier, ...rates }) => {
          const inclusive = inclusiveStarts.has(`${providerId}/${id}:${tier.size}`);
          return { start_context_length: inclusive ? tier.size : tier.size + 1, ...base, ...rates };
        })
        .sort((a, b) => a.start_context_length - b.start_context_length)
    : context_over_200k
      ? [{ start_context_length: 200_001, ...base, ...context_over_200k }]
      : [];
  return ModelPricingSchema.safeParse([{ start_context_length: 0, ...base }, ...longer]).data;
}

export const ModelsDevModelSchema = z.object({
  id: z.string(),
  cost: modelsDevPricing.optional().catch(undefined),
  name: z.string().optional(),
  reasoning: z.boolean().optional(),
  reasoning_options: z.array(ReasoningOptionSchema).optional().catch(undefined),
  status: z.enum(['alpha', 'beta', 'deprecated']).optional().catch(undefined),
  limit: z
    .object({
      context: z.number().optional(),
      output: z.number().optional(),
    })
    .optional(),
  modalities: z
    .object({
      input: z.array(ModalitySchema).optional(),
      output: z.array(ModalitySchema).optional(),
    })
    .optional(),
  tool_call: z.boolean().optional(),
  provider: z
    .object({ npm: z.string().optional(), api: z.string().optional() })
    .optional()
    .catch(undefined),
  canonical_model_id: z.string().optional().catch(undefined),
});

export type ModelsDevModel = z.infer<typeof ModelsDevModelSchema> & { pricing?: ModelPricing };

export const ModelsDevProviderSchema = z.object({
  name: z.string().optional().catch(undefined),
  /** The AI SDK package that talks to the provider. */
  npm: z.string().optional().catch(undefined),
  /** The API root, when the SDK package has no default for it; may hold `${VAR}` templates. */
  api: z.string().optional().catch(undefined),
  /** The environment variables the SDK package reads, such as `AZURE_RESOURCE_NAME`. */
  env: z.array(z.string()).optional().catch(undefined),
  models: z.record(z.string(), ModelsDevModelSchema),
});

export type ModelsDevProvider = Omit<z.infer<typeof ModelsDevProviderSchema>, 'models'> & {
  models: Record<string, ModelsDevModel>;
};

export const ModelsDevCatalogSchema = z.record(z.string(), z.unknown());

export type ModelsDevCatalog = z.infer<typeof ModelsDevCatalogSchema>;

export const modelsDevCatalogSource: MetadataSource<ModelsDevCatalog> = {
  url: 'https://models.dev/api.json',
  parse: raw => {
    const catalog = ModelsDevCatalogSchema.parse(raw);
    assertMinimumCount(modelsDevCatalogSource.url, Object.keys(catalog).length, 10);
    return catalog;
  },
};

export function loadModelsDevCatalog(): Promise<ModelsDevCatalog> {
  return getMetadata(modelsDevCatalogSource, readDb);
}

// The stable catalog owns discovery. Its v2 counterpart retains time-of-day rules and the
// distinction between exclusive and inclusive context thresholds that v1 flattens away.
export const modelsDevPricingSource: MetadataSource<ModelsDevCatalog> = {
  url: 'https://models.dev/experimental/v2.0/api.json',
  parse: raw => {
    const catalog = ModelsDevCatalogSchema.parse(raw);
    assertMinimumCount(modelsDevPricingSource.url, Object.keys(catalog).length, 10);
    return catalog;
  },
};

export function loadModelsDevPricingCatalog() {
  // An experimental catalog outage must never prevent an import or add a live fetch to it.
  return readStoredMetadata(modelsDevPricingSource, readDb);
}

const v2Provider = z.object({ models: z.record(z.string(), z.unknown()) });
const v2Model = z.object({ cost: z.unknown() });

/** Look up prices by the original models.dev ID before adapting IDs for Bedrock or Vertex. */
export function applyModelsDevPricing(
  provider: ModelsDevProvider,
  providerId: string,
  catalog: ModelsDevCatalog | null | undefined
) {
  // v2 folds two v1 provider aliases into their parent catalogs. This affects only the
  // price lookup, not the provider, model ID or endpoint used for inference.
  const pricingProviderId =
    providerId === 'google-vertex-anthropic'
      ? 'google-vertex'
      : providerId === 'azure-cognitive-services'
        ? 'azure'
        : providerId;
  const entry = v2Provider.safeParse(catalog?.[pricingProviderId]);
  const models = entry.data?.models;
  const asOf = new Date();
  for (const model of Object.values(provider.models)) {
    const v2 = models && v2Model.safeParse(models[model.id]).data;
    model.pricing =
      (v2 && modelsDevV2Pricing(v2.cost, asOf)) ?? modelsDevV1Pricing(pricingProviderId, model);
  }
}

export type RawModel = {
  id: string;
  pricing?: DirectByokModel['pricing'];
  name?: string;
  context_length?: number;
  max_completion_tokens?: number;
  input_modalities?: ReadonlyArray<z.infer<typeof ModalitySchema>>;
  flags?: ReadonlyArray<DirectByokModelFlag>;
  reasoning_options?: ReasoningOption[];
  endpoint?: DirectByokModelEndpoint;
};

const DEFAULT_CONTEXT_LENGTH = 200_000;
const DEFAULT_MAX_COMPLETION_TOKENS = 32_000;

/**
 * A fetched model as BYOK model lists store it: a missing name or limit gets a default, image
 * input sets the `vision` flag, and the max output never exceeds the context window.
 */
export function normalizeRawModel(raw: RawModel): Omit<DirectByokModel, 'catalog_model_id'> {
  const name = raw.name ?? shortenDisplayName(raw.id);
  const context_length = raw.context_length ?? DEFAULT_CONTEXT_LENGTH;
  const flags = new Set(raw.flags);
  if (raw.input_modalities?.includes('image')) flags.add('vision');
  const max_completion_tokens = Math.min(
    raw.max_completion_tokens ?? DEFAULT_MAX_COMPLETION_TOKENS,
    context_length
  );
  return {
    id: raw.id,
    pricing: raw.pricing,
    name,
    flags: flags.size > 0 ? [...flags] : undefined,
    context_length,
    max_completion_tokens,
    reasoning_options: raw.reasoning_options,
    ...(raw.endpoint && { endpoint: raw.endpoint }),
  };
}

export function shortenDisplayName(id: string): string;
export function shortenDisplayName(id: string | undefined): string | undefined;
export function shortenDisplayName(id: string | undefined) {
  if (!id) return undefined;
  const slash = id.lastIndexOf('/');
  return slash >= 0 ? id.slice(slash + 1).trim() : id;
}

// models.dev `[]` and effort values the gateway cannot send are treated as unknown, so that
// reasoning models fall back to the model-name defaults when served.
function supportedReasoningOptions(
  options: ReasoningOption[] | undefined
): ReasoningOption[] | undefined {
  return options?.length && toLegacyVariants(options, undefined) ? options : undefined;
}

export function isUsableModelsDevModel(model: ModelsDevModel) {
  return (
    model.status !== 'deprecated' &&
    (!model.modalities?.output || model.modalities.output.includes('text')) &&
    model.tool_call !== false &&
    (!model.modalities?.input || model.modalities.input.includes('text'))
  );
}

export function toRawModel(model: ModelsDevModel): RawModel {
  return {
    id: model.id,
    pricing: model.pricing,
    name: shortenDisplayName(model.name),
    context_length: model.limit?.context,
    max_completion_tokens: model.limit?.output,
    input_modalities: model.modalities?.input,
    flags: model.reasoning ? ['reasoning'] : undefined,
    reasoning_options: supportedReasoningOptions(model.reasoning_options),
  };
}
