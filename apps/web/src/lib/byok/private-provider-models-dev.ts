import {
  ByokPrivateModelIdSchema,
  ByokPrivateModelSchema,
  ByokPrivateProviderReasoningFormatSchema,
  type ReasoningOption,
  type ByokPrivateModel,
  type ByokPrivateProviderReasoningFormat,
  type CustomLlmApiKind,
  type CustomLlmProvider,
} from '@kilocode/db/schema-types';
import {
  AWS_BEDROCK_ENDPOINTS,
  AwsBedrockEndpointSchema,
  getAwsBedrockResponseTransforms,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/bedrock-byok';
import {
  GcpVertexEndpointSchema,
  toGcpVertexOpenApiModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/vertex-byok';
import { isGeminiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { parseAwsBedrockModelsDevModels } from '@/lib/providers/direct-byok/bedrock-models';
import {
  isUsableModelsDevModel,
  normalizeRawModel,
  toRawModel,
  ModelsDevProviderSchema,
  type ModelsDevCatalog,
  type ModelsDevProvider,
  type RawModel,
} from '@/lib/providers/direct-byok/models-dev';
import {
  indexCatalogModelIdsByCanonicalId,
  mapModelsDevModelsToCatalogIds,
} from '@/lib/providers/direct-byok/sync-direct-byok';
import { parseGcpVertexModelsDevModels } from '@/lib/providers/direct-byok/vertex-models';
import {
  MAX_LISTED_MODELS,
  toByokPrivateModelId,
  uniqueModelId,
} from '@/lib/byok/private-provider-models';
import { listModelsDevPlaceholders } from '@/lib/byok/private-provider-models-dev-placeholders';
import type {
  ByokPrivateProviderModelsDevProposal,
  ModelsDevProviderSummary,
} from '@/lib/byok/types';

const MAX_INTERNAL_ID_LENGTH = 500;
const MAX_NAME_LENGTH = 200;
const MAX_PROVIDER_NAME_LENGTH = 100;

const AMAZON_BEDROCK_ID = 'amazon-bedrock';
const GOOGLE_VERTEX_ID = 'google-vertex';
const VERTEX_OPENAPI_BASE_URL =
  'https://${GOOGLE_VERTEX_ENDPOINT}/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}/endpoints/openapi';

type Route = {
  base_url: string;
  api_kinds: CustomLlmApiKind[];
  client_provider: CustomLlmProvider;
  reasoning_format: ByokPrivateProviderReasoningFormat;
};

type Candidate = {
  /** The model's id in its models.dev provider entry. */
  sourceId: string;
  internalId: string;
  raw: RawModel;
  route: Route;
};

type ApiOfSdk = Pick<Route, 'api_kinds' | 'client_provider'>;

const CHAT_COMPLETIONS: ApiOfSdk = {
  api_kinds: ['chat_completions'],
  client_provider: 'openrouter',
};
const MESSAGES: ApiOfSdk = { api_kinds: ['messages'], client_provider: 'anthropic' };
const RESPONSES: ApiOfSdk = {
  api_kinds: ['responses', 'chat_completions'],
  client_provider: 'openai',
};
const VERCEL_GATEWAY: ApiOfSdk = {
  api_kinds: ['chat_completions', 'responses'],
  client_provider: 'openrouter',
};

/** SDKs for the native Gemini API, which the gateway cannot proxy. */
const NATIVE_GEMINI_SDKS: ReadonlySet<string> = new Set([
  '@ai-sdk/google',
  '@ai-sdk/google-vertex',
]);

/** The APIs an AI SDK package speaks; any other package is taken to speak Chat Completions. */
function getSdkApis(npm: string | undefined): ApiOfSdk | null {
  if (npm && NATIVE_GEMINI_SDKS.has(npm)) return null;
  switch (npm) {
    case '@ai-sdk/anthropic':
    case '@ai-sdk/google-vertex/anthropic':
      return MESSAGES;
    case '@ai-sdk/openai':
    case '@ai-sdk/azure':
      return RESPONSES;
    case '@ai-sdk/gateway':
      return VERCEL_GATEWAY;
    default:
      return CHAT_COMPLETIONS;
  }
}

/** The documented default API roots of well-known AI SDK packages. */
const SDK_DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  '@ai-sdk/anthropic': 'https://api.anthropic.com/v1',
  '@ai-sdk/openai': 'https://api.openai.com/v1',
  '@ai-sdk/mistral': 'https://api.mistral.ai/v1',
  '@ai-sdk/xai': 'https://api.x.ai/v1',
  '@ai-sdk/groq': 'https://api.groq.com/openai/v1',
  '@ai-sdk/deepseek': 'https://api.deepseek.com',
  '@ai-sdk/gateway': 'https://ai-gateway.vercel.sh/v1',
  '@ai-sdk/cerebras': 'https://api.cerebras.ai/v1',
  '@ai-sdk/togetherai': 'https://api.together.xyz/v1',
  '@ai-sdk/deepinfra': 'https://api.deepinfra.com/v1/openai',
  '@ai-sdk/perplexity': 'https://api.perplexity.ai',
};

const SDK_REASONING_FORMATS: Readonly<Record<string, ByokPrivateProviderReasoningFormat>> = {
  '@openrouter/ai-sdk-provider': 'reasoning-details',
  '@ai-sdk/deepseek': 'reasoning-content',
  '@ai-sdk/xai': 'reasoning-content',
  '@ai-sdk/groq': 'reasoning',
};

const PROVIDER_REASONING_FORMATS: Readonly<Record<string, ByokPrivateProviderReasoningFormat>> = {
  openrouter: 'reasoning-details',
  deepseek: 'reasoning-content',
  xai: 'reasoning-content',
  groq: 'reasoning',
};

function stripTrailingSlashes(url: string) {
  return url.replace(/\/+$/, '');
}

/**
 * The route of a model served through its provider's AI SDK package, or of the provider as a
 * whole when `model` is omitted. A per-model API root counts only together with a per-model
 * package: the API root of a model that names no package of its own belongs to another protocol,
 * such as Vercel's native gateway protocol.
 */
function resolveGenericRoute(
  providerId: string,
  provider: ModelsDevProvider,
  model?: ModelsDevProvider['models'][string]
): Route | null {
  const modelNpm = model?.provider?.npm;
  const npm = modelNpm ?? provider.npm;
  const apis = getSdkApis(npm);
  if (!apis) return null;
  const api = modelNpm ? (model.provider?.api ?? provider.api) : provider.api;
  const reasoning_format =
    apis.client_provider === 'anthropic'
      ? 'reasoning-details'
      : (npm && SDK_REASONING_FORMATS[npm]) ||
        (!modelNpm || modelNpm === provider.npm
          ? PROVIDER_REASONING_FORMATS[providerId]
          : undefined) ||
        'reasoning-details';
  return {
    base_url: stripTrailingSlashes(api ?? (npm && SDK_DEFAULT_BASE_URLS[npm]) ?? ''),
    ...apis,
    reasoning_format,
  };
}

function toReasoningFormat(transform: string | null): ByokPrivateProviderReasoningFormat {
  if (transform === null) return 'reasoning-details';
  const format = ByokPrivateProviderReasoningFormatSchema.safeParse(transform);
  return format.success ? format.data : 'reasoning-details';
}

const CLIENT_PROVIDER_OF_API = {
  chat_completions: 'openrouter',
  messages: 'anthropic',
  responses: 'openai',
} as const satisfies Record<CustomLlmApiKind, CustomLlmProvider>;

function routeKey(route: Route) {
  return JSON.stringify([
    route.base_url,
    [...route.api_kinds].sort(),
    route.client_provider,
    route.reasoning_format,
  ]);
}

/** The route that most candidates use; the first of equally common ones. */
function mostCommonRoute(candidates: ReadonlyArray<Candidate>): Route | null {
  const counts = new Map<string, { route: Route; count: number }>();
  for (const { route } of candidates) {
    const entry = counts.get(routeKey(route)) ?? { route, count: 0 };
    entry.count++;
    counts.set(routeKey(route), entry);
  }
  let best: { route: Route; count: number } | null = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) best = entry;
  }
  return best?.route ?? null;
}

function selectBedrockCandidates(provider: ModelsDevProvider): Candidate[] {
  return parseAwsBedrockModelsDevModels(provider).flatMap(raw => {
    const endpoint = AwsBedrockEndpointSchema.safeParse(raw.endpoint);
    if (!endpoint.success) return [];
    const { api, url } = AWS_BEDROCK_ENDPOINTS[endpoint.data];
    return [
      {
        sourceId: raw.id,
        internalId: raw.id,
        raw,
        route: {
          base_url: url('${AWS_REGION}'),
          api_kinds: [api],
          client_provider: CLIENT_PROVIDER_OF_API[api],
          reasoning_format: toReasoningFormat(
            getAwsBedrockResponseTransforms(endpoint.data, raw.id)
          ),
        },
      },
    ];
  });
}

/**
 * Vertex AI's Claude and Mistral models are called on `rawPredict` URLs that hold the model in
 * the path, which a private provider cannot express, so only its OpenAI-compatible endpoint is
 * proposed.
 */
function selectVertexCandidates(provider: ModelsDevProvider): Candidate[] {
  return parseGcpVertexModelsDevModels(provider).flatMap(raw => {
    const endpoint = GcpVertexEndpointSchema.safeParse(raw.endpoint);
    if (!endpoint.success) return [];
    const internalId = toGcpVertexOpenApiModelId(raw.id);
    const route = (() => {
      switch (endpoint.data) {
        case 'openapi':
          return {
            ...CHAT_COMPLETIONS,
            reasoning_format: isGeminiModel(internalId)
              ? ('gemini-thought' as const)
              : ('reasoning-content' as const),
          };
        case 'openapi-responses':
          return {
            api_kinds: ['responses' as const],
            client_provider: 'openai' as const,
            reasoning_format: 'reasoning-details' as const,
          };
        default:
          return null;
      }
    })();
    return route
      ? [
          {
            sourceId: raw.id,
            internalId,
            raw,
            route: { base_url: VERTEX_OPENAPI_BASE_URL, ...route },
          },
        ]
      : [];
  });
}

function selectGenericCandidates(providerId: string, provider: ModelsDevProvider): Candidate[] {
  return Object.values(provider.models).flatMap(model => {
    if (!isUsableModelsDevModel(model)) return [];
    const route = resolveGenericRoute(providerId, provider, model);
    return route
      ? [{ sourceId: model.id, internalId: model.id, raw: toRawModel(model), route }]
      : [];
  });
}

/** The importable models of a models.dev provider, with the route that serves each. */
function collectCandidates(
  providerId: string,
  provider: ModelsDevProvider
): { route: Route; candidates: Candidate[] } | null {
  const selected =
    providerId === AMAZON_BEDROCK_ID
      ? selectBedrockCandidates(provider)
      : providerId === GOOGLE_VERTEX_ID
        ? selectVertexCandidates(provider)
        : selectGenericCandidates(providerId, provider);
  const internalIds = new Set<string>();
  const candidates: Candidate[] = [];
  for (const candidate of selected) {
    if (candidates.length >= MAX_LISTED_MODELS) break;
    const { internalId } = candidate;
    if (
      internalIds.has(internalId) ||
      internalId.length > MAX_INTERNAL_ID_LENGTH ||
      !toByokPrivateModelId(internalId)
    ) {
      continue;
    }
    internalIds.add(internalId);
    candidates.push(candidate);
  }
  if (candidates.length === 0) return null;
  const hasOwnRoute = providerId !== AMAZON_BEDROCK_ID && providerId !== GOOGLE_VERTEX_ID;
  const route =
    (hasOwnRoute && resolveGenericRoute(providerId, provider)) || mostCommonRoute(candidates);
  return route ? { route, candidates } : null;
}

/**
 * The credentials the provider's API most likely takes: AWS keys for Bedrock, a service account
 * for Vertex, and the `x-api-key` header that Anthropic's own API expects; otherwise a Bearer key.
 */
function suggestCredentialsType(
  providerId: string,
  provider: ModelsDevProvider
): ByokPrivateProviderModelsDevProposal['credentials_type'] {
  if (providerId === AMAZON_BEDROCK_ID) return 'aws_bedrock';
  if (providerId === GOOGLE_VERTEX_ID) return 'service_account';
  return provider.npm === '@ai-sdk/anthropic' ? 'x-api-key' : 'api_key';
}

function parseProvider(entry: unknown): ModelsDevProvider | null {
  const parsed = ModelsDevProviderSchema.safeParse(entry);
  return parsed.success ? parsed.data : null;
}

/** The models.dev providers that a private provider can be proposed from, by name. */
export function listModelsDevProvidersForPrivateProvider(
  catalog: ModelsDevCatalog
): ModelsDevProviderSummary[] {
  const summaries: ModelsDevProviderSummary[] = [];
  for (const [id, entry] of Object.entries(catalog)) {
    const provider = parseProvider(entry);
    const collected = provider && collectCandidates(id, provider);
    if (!provider || !collected) continue;
    summaries.push({
      id,
      name: provider.name?.trim() || id,
      model_count: collected.candidates.length,
    });
  }
  return summaries.sort(
    (a, b) =>
      a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id)
  );
}

/** The model's own settings, where they differ from the provider's. */
function toRouteOverrides(
  route: Route,
  providerRoute: Route
): Pick<ByokPrivateModel, 'base_url' | 'api_kinds' | 'client_provider' | 'reasoning_format'> {
  const sameApiKinds =
    route.api_kinds.length === providerRoute.api_kinds.length &&
    route.api_kinds.every(kind => providerRoute.api_kinds.includes(kind));
  return {
    ...(route.base_url !== providerRoute.base_url && { base_url: route.base_url }),
    ...(!sameApiKinds && { api_kinds: route.api_kinds }),
    ...(route.client_provider !== providerRoute.client_provider && {
      client_provider: route.client_provider,
    }),
    ...(route.reasoning_format !== providerRoute.reasoning_format && {
      reasoning_format: route.reasoning_format,
    }),
  };
}

/**
 * Public model ids: a model that models.dev maps to a Kilo catalog model keeps that id when
 * private providers may serve it, and no earlier model has it; every other model gets the id of
 * its upstream id.
 */
async function assignPublicIds(
  candidates: ReadonlyArray<Candidate>,
  catalogIds: ReadonlyMap<string, string>,
  isServableCatalogModelId: (id: string) => Promise<boolean>
): Promise<string[]> {
  const distinctCatalogIds = [
    ...new Set(
      candidates.flatMap(({ sourceId }) => {
        const catalogId = catalogIds.get(sourceId);
        return catalogId && ByokPrivateModelIdSchema.safeParse(catalogId).success
          ? [catalogId]
          : [];
      })
    ),
  ];
  const servable = new Set(
    (
      await Promise.all(
        distinctCatalogIds.map(async id => ((await isServableCatalogModelId(id)) ? id : null))
      )
    ).filter((id): id is string => id !== null)
  );

  const taken = new Set<string>();
  const ids: Array<string | undefined> = candidates.map(({ sourceId }) => {
    const catalogId = catalogIds.get(sourceId);
    if (!catalogId || !servable.has(catalogId) || taken.has(catalogId)) return undefined;
    taken.add(catalogId);
    return catalogId;
  });
  return candidates.map(({ internalId }, index) => {
    const id = ids[index];
    if (id) return id;
    const unique = uniqueModelId(toByokPrivateModelId(internalId) ?? internalId, taken);
    taken.add(unique);
    return unique;
  });
}

function positiveLimit(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * The reasoning options models.dev states for a model, as direct BYOK's models.dev sync keeps them
 * (`toRawModel`), when a private model can store them; otherwise the gateway guesses from the id.
 */
function storableReasoningOptions(
  options: ReasoningOption[] | undefined
): Pick<ByokPrivateModel, 'reasoning_options'> | undefined {
  const parsed = ByokPrivateModelSchema.shape.reasoning_options.safeParse(options);
  return parsed.success && parsed.data ? { reasoning_options: parsed.data } : undefined;
}

/**
 * An initial private provider configuration from a models.dev provider, for a form to start from.
 * Base URLs may hold `${NAME}` templates (see `placeholders`) or be empty when models.dev does
 * not know the API root. Returns null for a provider that is unknown or has no importable model.
 * Nothing is stored and no credentials are used.
 */
export async function proposeByokPrivateProviderFromModelsDev(
  catalog: ModelsDevCatalog,
  providerId: string,
  options: { isServableCatalogModelId: (id: string) => Promise<boolean> }
): Promise<ByokPrivateProviderModelsDevProposal | null> {
  if (!Object.hasOwn(catalog, providerId)) return null;
  const provider = parseProvider(catalog[providerId]);
  const collected = provider && collectCandidates(providerId, provider);
  if (!provider || !collected) return null;
  const { route: providerRoute, candidates } = collected;

  const catalogIds = mapModelsDevModelsToCatalogIds(
    provider,
    indexCatalogModelIdsByCanonicalId(catalog)
  );
  const ids = await assignPublicIds(candidates, catalogIds, options.isServableCatalogModelId);

  const models = candidates.map(({ raw, internalId, route }, index): ByokPrivateModel => {
    // models.dev states an unknown limit as 0 for some models; the defaults apply instead.
    const normalized = normalizeRawModel({
      ...raw,
      context_length: positiveLimit(raw.context_length),
      max_completion_tokens: positiveLimit(raw.max_completion_tokens),
    });
    const name = normalized.name.trim().slice(0, MAX_NAME_LENGTH);
    return {
      id: ids[index],
      internal_id: internalId,
      ...(name && { name }),
      ...(normalized.flags && { flags: normalized.flags }),
      context_length: normalized.context_length,
      max_completion_tokens: normalized.max_completion_tokens,
      ...(normalized.flags?.includes('reasoning') &&
        storableReasoningOptions(normalized.reasoning_options)),
      ...toRouteOverrides(route, providerRoute),
    };
  });

  return {
    credentials_type: suggestCredentialsType(providerId, provider),
    definition: {
      name: (provider.name?.trim() || providerId).slice(0, MAX_PROVIDER_NAME_LENGTH),
      base_url: providerRoute.base_url,
      api_kinds: providerRoute.api_kinds,
      client_provider: providerRoute.client_provider,
      reasoning_format: providerRoute.reasoning_format,
      models,
    },
    placeholders: listModelsDevPlaceholders([
      providerRoute.base_url,
      ...models.map(model => model.base_url),
    ]),
  };
}
