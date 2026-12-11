import {
  BYOK_PRIVATE_MODEL_INTERNAL_ID_MAX_LENGTH,
  BYOK_PRIVATE_MODEL_NAME_MAX_LENGTH,
  BYOK_PRIVATE_PROVIDER_NAME_MAX_LENGTH,
  ByokPrivateBedrockEndpointSchema,
  ByokPrivateModelBaseSchema,
  ByokPrivateModelIdSchema,
  VERTEX_MODEL_ID_PATTERN,
  type ByokPrivateBedrockEndpoint,
  type ByokPrivateModel,
  type ByokPrivateProviderReasoningFormat,
  type ByokPrivateVertexModelFamily,
  type ReasoningOption,
} from '@kilocode/db/schema-types';
import { toGcpVertexOpenApiModelId } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';
import { GcpVertexEndpointSchema } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/vertex';
import { isGeminiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { parseAwsBedrockModelsDevModels } from '@/lib/byok/private-provider-bedrock-models';
import {
  isUsableModelsDevModel,
  normalizeRawModel,
  toRawModel,
  ModelsDevProviderSchema,
  type ModelsDevCatalog,
  type ModelsDevModel,
  type ModelsDevProvider,
  type RawModel,
} from '@/lib/providers/direct-byok/models-dev';
import {
  indexCatalogModelIdsByCanonicalId,
  mapModelsDevModelsToCatalogIds,
} from '@/lib/providers/direct-byok/sync-direct-byok';
import { parseGcpVertexModelsDevModels } from '@/lib/byok/private-provider-vertex-models';
import { MAX_LISTED_MODELS } from '@/lib/byok/private-provider-models';
import { toByokPrivateModelId, uniqueModelId } from '@/lib/byok/private-provider-model-id';
import { listModelsDevPlaceholders } from '@/lib/byok/private-provider-models-dev-placeholders';
import type {
  ByokPrivateProviderModelsDevProposal,
  ImportedByokPrivateModel,
  ImportedModelGuess,
  ModelsDevProviderSummary,
  ProposedByokPrivateProviderDefinition,
} from '@/lib/byok/types';

const AMAZON_BEDROCK_ID = 'amazon-bedrock';
const GOOGLE_VERTEX_ID = 'google-vertex';
const GOOGLE_VERTEX_ANTHROPIC_ID = 'google-vertex-anthropic';

/** A proposal's private provider settings, without its name and models. */
type ProposedConnection = ProposedByokPrivateProviderDefinition extends infer Definition
  ? Definition extends unknown
    ? Omit<Definition, 'name' | 'models'>
    : never
  : never;

type Candidate = {
  /** The model's id in its models.dev provider entry. */
  sourceId: string;
  internalId: string;
  raw: RawModel;
  endpoint?: ByokPrivateBedrockEndpoint;
  family?: ByokPrivateVertexModelFamily;
};

/** The settings of a standard private provider that follow from its AI SDK package. */
type SdkSettings = Omit<Extract<ProposedConnection, { type: 'standard' }>, 'type' | 'base_url'>;

/** SDKs for the native Gemini API, which the gateway cannot proxy. */
const NATIVE_GEMINI_SDKS: ReadonlySet<string> = new Set([
  '@ai-sdk/google',
  '@ai-sdk/google-vertex',
]);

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

/**
 * The default API root of Azure OpenAI's AI SDK package, under the resource name placeholder that
 * models.dev names in the provider's environment variables.
 */
function azureDefaultBaseUrl(provider: ModelsDevProvider) {
  const resourceName = provider.env?.find(name => name.endsWith('_RESOURCE_NAME'));
  return `https://\${${resourceName ?? 'AZURE_RESOURCE_NAME'}}.openai.azure.com/openai/v1`;
}

function sdkDefaultBaseUrl(npm: string | undefined, provider: ModelsDevProvider) {
  if (npm === '@ai-sdk/azure') return azureDefaultBaseUrl(provider);
  return npm ? SDK_DEFAULT_BASE_URLS[npm] : undefined;
}

/**
 * Upstreams that speak OpenRouter's reasoning shape, or another than the `reasoning_content` that
 * most OpenAI-compatible upstreams use. `reasoning-details` sends OpenRouter's `reasoning` object
 * as is, which strict upstreams such as OpenAI's and Azure's reject. Mistral's reasoning models
 * need its thinking format, which the gateway applies only to models with the `reasoning` flag.
 */
const SDK_REASONING_FORMATS: Readonly<Record<string, ByokPrivateProviderReasoningFormat>> = {
  '@openrouter/ai-sdk-provider': 'reasoning-details',
  '@ai-sdk/gateway': 'reasoning-details',
  '@ai-sdk/groq': 'reasoning',
  '@ai-sdk/mistral': 'mistral-thinking',
};

const PROVIDER_REASONING_FORMATS: Readonly<Record<string, ByokPrivateProviderReasoningFormat>> = {
  openrouter: 'reasoning-details',
  groq: 'reasoning',
};

/**
 * The APIs an AI SDK package speaks, and the API clients use. OpenAI's and Azure's reasoning models
 * reject `max_tokens` over Chat Completions. Any other package is taken to speak Chat Completions.
 */
function getSdkSettings(providerId: string, npm: string | undefined): SdkSettings {
  const reasoning_format =
    (npm && SDK_REASONING_FORMATS[npm]) ||
    PROVIDER_REASONING_FORMATS[providerId] ||
    'reasoning-content';
  const settings = (
    api_kinds: SdkSettings['client_api'][],
    send_max_completion_tokens = false
  ): SdkSettings => ({
    api_kinds,
    client_api: api_kinds[0],
    reasoning_format,
    send_max_completion_tokens,
  });
  switch (npm) {
    case '@ai-sdk/anthropic':
      return settings(['messages']);
    case '@ai-sdk/openai':
    case '@ai-sdk/azure':
      return settings(['responses', 'chat_completions'], true);
    case '@ai-sdk/gateway':
      return settings(['chat_completions', 'responses']);
    default:
      return settings(['chat_completions']);
  }
}

function stripTrailingSlashes(url: string) {
  return url.replace(/\/+$/, '');
}

/**
 * The standard private provider a models.dev provider becomes, with the APIs and settings of the AI
 * SDK package it is served through. Null for the native Gemini API, which the gateway cannot proxy.
 */
function resolveGenericConnection(
  providerId: string,
  provider: ModelsDevProvider
): ProposedConnection | null {
  const { npm } = provider;
  if (npm && NATIVE_GEMINI_SDKS.has(npm)) return null;
  return {
    type: 'standard',
    base_url: stripTrailingSlashes(provider.api ?? sdkDefaultBaseUrl(npm, provider) ?? ''),
    ...getSdkSettings(providerId, npm),
  };
}

/**
 * Whether a model is served like its provider. A model with its own AI SDK package or API root
 * speaks another protocol or lives elsewhere, which one private provider cannot express.
 */
function isServedLikeProvider(provider: ModelsDevProvider, model: ModelsDevModel): boolean {
  const own = model.provider;
  if (!own?.npm) return true;
  if (own.npm !== provider.npm) return false;
  return !own.api || stripTrailingSlashes(own.api) === stripTrailingSlashes(provider.api ?? '');
}

function selectBedrockCandidates(provider: ModelsDevProvider): Candidate[] {
  return parseAwsBedrockModelsDevModels(provider).flatMap(raw => {
    const endpoint = ByokPrivateBedrockEndpointSchema.safeParse(raw.endpoint);
    return endpoint.success
      ? [{ sourceId: raw.id, internalId: raw.id, raw, endpoint: endpoint.data }]
      : [];
  });
}

/**
 * Gemini keeps its models.dev id, which the gateway gives its publisher. The open and partner
 * models are stored as the OpenAI-compatible endpoint names them. Claude and Mistral ids become a
 * path segment of their `rawPredict` URLs, so they must match `VERTEX_MODEL_ID_PATTERN`.
 */
function selectVertexCandidates(provider: ModelsDevProvider): Candidate[] {
  return parseGcpVertexModelsDevModels(provider).flatMap((raw): Candidate[] => {
    const endpoint = GcpVertexEndpointSchema.safeParse(raw.endpoint);
    if (!endpoint.success) return [];
    const candidate = (internalId: string, family: ByokPrivateVertexModelFamily): Candidate[] => [
      { sourceId: raw.id, internalId, raw, family },
    ];
    switch (endpoint.data) {
      case 'openapi':
        return isGeminiModel(raw.id)
          ? candidate(raw.id, 'gemini')
          : candidate(toGcpVertexOpenApiModelId(raw.id), 'other');
      case 'openapi-responses':
        return candidate(toGcpVertexOpenApiModelId(raw.id), 'other-responses');
      case 'anthropic':
        return VERTEX_MODEL_ID_PATTERN.test(raw.id) ? candidate(raw.id, 'claude') : [];
      case 'mistral':
        return VERTEX_MODEL_ID_PATTERN.test(raw.id) ? candidate(raw.id, 'mistral') : [];
    }
  });
}

/** models.dev's Claude-only Vertex provider. */
function selectVertexAnthropicCandidates(provider: ModelsDevProvider): Candidate[] {
  return Object.values(provider.models).flatMap(model =>
    isUsableModelsDevModel(model) && VERTEX_MODEL_ID_PATTERN.test(model.id)
      ? [
          {
            sourceId: model.id,
            internalId: model.id,
            raw: toRawModel(model),
            family: 'claude' as const,
          },
        ]
      : []
  );
}

function selectGenericCandidates(provider: ModelsDevProvider): Candidate[] {
  return Object.values(provider.models).flatMap(model =>
    isUsableModelsDevModel(model) && isServedLikeProvider(provider, model)
      ? [{ sourceId: model.id, internalId: model.id, raw: toRawModel(model) }]
      : []
  );
}

/** The private provider settings and importable models of a models.dev provider. */
function collectCandidates(
  providerId: string,
  provider: ModelsDevProvider
): { connection: ProposedConnection; candidates: Candidate[] } | null {
  let connection: ProposedConnection | null;
  let selected: Candidate[];
  switch (providerId) {
    case AMAZON_BEDROCK_ID:
      connection = { type: 'bedrock', region: '' };
      selected = selectBedrockCandidates(provider);
      break;
    // models.dev knows neither, so the form keeps its project and location (`global` by default).
    case GOOGLE_VERTEX_ID:
      connection = { type: 'vertex', project: '', location: '' };
      selected = selectVertexCandidates(provider);
      break;
    case GOOGLE_VERTEX_ANTHROPIC_ID:
      connection = { type: 'vertex', project: '', location: '' };
      selected = selectVertexAnthropicCandidates(provider);
      break;
    default:
      connection = resolveGenericConnection(providerId, provider);
      selected = connection ? selectGenericCandidates(provider) : [];
  }
  if (!connection) return null;
  const internalIds = new Set<string>();
  const candidates: Candidate[] = [];
  for (const candidate of selected) {
    if (candidates.length >= MAX_LISTED_MODELS) break;
    const { internalId } = candidate;
    if (
      internalIds.has(internalId) ||
      internalId.length > BYOK_PRIVATE_MODEL_INTERNAL_ID_MAX_LENGTH ||
      !toByokPrivateModelId(internalId)
    ) {
      continue;
    }
    internalIds.add(internalId);
    candidates.push(candidate);
  }
  return candidates.length > 0 ? { connection, candidates } : null;
}

/**
 * The credentials the provider's API most likely takes, one its type accepts: AWS keys for
 * Bedrock, a service account for Vertex, and the `x-api-key` header that Anthropic's Messages API
 * expects; otherwise a Bearer key.
 */
function suggestCredentialsType(
  connection: ProposedConnection
): ByokPrivateProviderModelsDevProposal['credentials_type'] {
  switch (connection.type) {
    case 'bedrock':
      return 'aws_bedrock';
    case 'vertex':
      return 'service_account';
    case 'standard':
      return connection.api_kinds.includes('messages') ? 'x-api-key' : 'api_key';
  }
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
  const parsed = ByokPrivateModelBaseSchema.shape.reasoning_options.safeParse(options);
  return parsed.success && parsed.data ? { reasoning_options: parsed.data } : undefined;
}

/**
 * An initial private provider configuration from a models.dev provider, for a form to start from.
 * A base URL may hold `${NAME}` templates (see `placeholders`) or be empty when models.dev does not
 * know the API root; the Bedrock region and Google Cloud project are left for the user. Models
 * whose own AI SDK package or API root differs from the provider's are left out. Returns null for
 * a provider that is unknown or has no importable model. Nothing is stored and no credentials are
 * used.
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
  const { connection, candidates } = collected;

  const catalogIds = mapModelsDevModelsToCatalogIds(
    provider,
    indexCatalogModelIdsByCanonicalId(catalog)
  );
  const ids = await assignPublicIds(candidates, catalogIds, options.isServableCatalogModelId);

  const models = candidates.map(
    ({ raw, internalId, endpoint, family }, index): ImportedByokPrivateModel => {
      // models.dev states an unknown limit as 0 for some models; the defaults apply instead.
      const contextLength = positiveLimit(raw.context_length);
      const maxCompletionTokens = positiveLimit(raw.max_completion_tokens);
      const normalized = normalizeRawModel({
        ...raw,
        context_length: contextLength,
        max_completion_tokens: maxCompletionTokens,
      });
      const guessed: ImportedModelGuess[] = [
        ...(raw.name?.trim() ? [] : (['name'] as const)),
        ...(contextLength === undefined ? (['context_length'] as const) : []),
        ...(maxCompletionTokens === undefined ? (['max_completion_tokens'] as const) : []),
      ];
      const name = normalized.name.trim().slice(0, BYOK_PRIVATE_MODEL_NAME_MAX_LENGTH);
      return {
        id: ids[index],
        internal_id: internalId,
        ...(name && { name }),
        ...(normalized.flags && { flags: normalized.flags }),
        context_length: normalized.context_length,
        max_completion_tokens: normalized.max_completion_tokens,
        ...(guessed.length > 0 && { guessed }),
        ...(normalized.flags?.includes('reasoning') &&
          storableReasoningOptions(normalized.reasoning_options)),
        ...(endpoint && { endpoint }),
        ...(family && { family }),
      };
    }
  );

  return {
    credentials_type: suggestCredentialsType(connection),
    definition: {
      ...connection,
      name: (provider.name?.trim() || providerId).slice(0, BYOK_PRIVATE_PROVIDER_NAME_MAX_LENGTH),
      models,
    },
    placeholders: listModelsDevPlaceholders(['base_url' in connection ? connection.base_url : '']),
  };
}
