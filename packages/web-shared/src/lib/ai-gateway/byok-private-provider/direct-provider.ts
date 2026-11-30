import {
  VERTEX_MODEL_ID_PATTERN,
  type ByokPrivateProviderCredentials,
  type ByokPrivateProviderDefinition,
  type ByokPrivateModel,
  type ByokPrivateProviderId,
} from '@kilocode/db/schema-types';
import {
  getByokPrivateModelApiKinds,
  getByokPrivateModelBaseUrl,
  getByokPrivateModelClientApiKind,
  getByokPrivateModelRequestFormat,
  getByokPrivateModelResponseTransform,
  getByokPrivateModelSendsPromptCacheKey,
  parseByokPrivateProviderCredentials,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import { getGoogleServiceAccountAccessToken } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account';
import {
  credentialHeaders,
  type DirectByokModel,
  type DirectByokProvider,
  type DirectByokUpstream,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import { dropThinkingBlocksOnPrefixMismatch } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/thinking-block-binding';
import {
  getGcpVertexRawPredictUrl,
  toGcpVertexAnthropicRequest,
  toMistralChatCompletionsBody,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/vertex-byok';
import { getFallbackReasoningOptions } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-options';

const ANTHROPIC_VERSION = '2023-06-01';

/** The stored private provider credentials do not parse, so no request can authenticate. */
export class InvalidByokPrivateProviderCredentialsError extends Error {
  constructor(providerId: ByokPrivateProviderId) {
    super(`Private provider ${providerId} has invalid credentials`);
    this.name = 'InvalidByokPrivateProviderCredentialsError';
  }
}

/** The user and session ids `applyTrackingIds` sets; `prompt_cache_key` is decided separately. */
function removeTrackingIds(body: Record<string, unknown>) {
  delete body.user;
  delete body.safety_identifier;
  delete body.session_id;
  const metadata = body.metadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return;
  const { user_id: _userId, ...rest } = metadata as Record<string, unknown>;
  if (Object.keys(rest).length === 0) delete body.metadata;
  else body.metadata = rest;
}

function parseCredentials(
  providerId: ByokPrivateProviderId,
  credential: string
): ByokPrivateProviderCredentials {
  const credentials = parseByokPrivateProviderCredentials(credential);
  if (!credentials) throw new InvalidByokPrivateProviderCredentialsError(providerId);
  return credentials;
}

/** A listed model of the private provider: its id is the one clients use after the provider id. */
function toDirectByokModel(model: ByokPrivateModel): DirectByokModel {
  return {
    id: model.id,
    name: model.name ?? model.id,
    flags: model.flags,
    context_length: model.context_length,
    max_completion_tokens: model.max_completion_tokens,
    // In catalog mode the private provider serves each model under the catalog id it is named after.
    catalog_model_id: model.id,
    reasoning_options: model.flags?.includes('reasoning')
      ? (getFallbackReasoningOptions(model.id) ?? getFallbackReasoningOptions(model.internal_id))
      : undefined,
  };
}

/**
 * The URL requests for `model` go to, and whether the gateway still appends the chat API path.
 * Vertex AI's Claude and Mistral models take the upstream model id and the streaming mode in the
 * path under the base URL, so the origin stays the base URL's.
 */
function getByokPrivateModelRequestUrl(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel,
  stream: boolean
): Pick<DirectByokUpstream, 'apiUrl' | 'disableUrlSuffix'> {
  const baseUrl = getByokPrivateModelBaseUrl(definition, model);
  const requestFormat = getByokPrivateModelRequestFormat(definition, model);
  if (requestFormat === 'standard') return { apiUrl: baseUrl, disableUrlSuffix: false };
  // The schema checks this too; the id must stay one path segment of the saved origin's URL.
  if (!VERTEX_MODEL_ID_PATTERN.test(model.internal_id)) {
    throw new Error('Invalid Vertex AI model id');
  }
  switch (requestFormat) {
    case 'vertex-anthropic':
      return {
        apiUrl: getGcpVertexRawPredictUrl(baseUrl, 'anthropic', model.internal_id, stream),
        disableUrlSuffix: true,
      };
    case 'vertex-mistral':
      return {
        apiUrl: getGcpVertexRawPredictUrl(baseUrl, 'mistralai', model.internal_id, stream),
        disableUrlSuffix: true,
      };
  }
}

/** The upstream authentication for private provider credentials. */
export async function resolveByokPrivateProviderUpstreamAuth(
  credentials: ByokPrivateProviderCredentials
): Promise<Pick<DirectByokUpstream, 'apiKey' | 'apiKeyHeader' | 'awsBedrock'>> {
  switch (credentials.type) {
    case 'api_key':
      return { apiKey: credentials.api_key, apiKeyHeader: null };
    case 'x-api-key':
      return { apiKey: credentials.api_key, apiKeyHeader: 'x-api-key' };
    case 'service_account':
      return {
        apiKey: await getGoogleServiceAccountAccessToken(credentials),
        apiKeyHeader: null,
      };
    case 'aws_bedrock':
      return { apiKey: '', apiKeyHeader: null, awsBedrock: credentials };
  }
}

function createProvider(
  providerId: ByokPrivateProviderId,
  definition: ByokPrivateProviderDefinition
): DirectByokProvider {
  const privateModels = new Map(definition.models.map(model => [model.id, model]));
  const models = definition.models.map(toDirectByokModel);
  const privateModel = ({ id }: Pick<DirectByokModel, 'id'>) => {
    const model = privateModels.get(id);
    if (!model) throw new Error(`Private provider ${providerId} has no model ${id}`);
    return model;
  };
  return {
    id: providerId,
    private_provider: { name: definition.name },
    models: async () => models,
    upstreamModelId: model => privateModel(model).internal_id,
    getModelChatApi: model => getByokPrivateModelClientApiKind(definition, privateModel(model)),
    getModelChatApis: model => getByokPrivateModelApiKinds(definition, privateModel(model)),
    catalogModeOverride: model => privateModels.get(model.id)?.serve_catalog_models,
    chatCompletionsHeaders: credentialHeaders,
    async resolveUpstream({ credential, model, stream }) {
      const served = privateModel(model);
      return {
        ...getByokPrivateModelRequestUrl(definition, served, stream),
        apiUrlOverrides: {},
        ...(await resolveByokPrivateProviderUpstreamAuth(parseCredentials(providerId, credential))),
        supportedChatApis: getByokPrivateModelApiKinds(definition, served),
        // The Vertex AI formats return Anthropic Messages or Mistral's reasoning as is, like `vertex-byok`.
        responseTransforms:
          getByokPrivateModelRequestFormat(definition, served) === 'standard'
            ? getByokPrivateModelResponseTransform(definition, served)
            : null,
      };
    },
    transformRequest({ model, request, extraHeaders, directByokModel }) {
      const served = privateModel(directByokModel);
      const body = request.body as Record<string, unknown>;
      // An organization's upstream has no use for the user and session ids Kilo adds.
      removeTrackingIds(body);
      const requestFormat = getByokPrivateModelRequestFormat(definition, served);
      if (
        requestFormat !== 'standard' ||
        !getByokPrivateModelSendsPromptCacheKey(definition, served)
      ) {
        delete body.prompt_cache_key;
      }
      switch (requestFormat) {
        case 'standard':
          if (request.kind !== 'messages') return;
          // Anthropic's own API rejects Messages requests without it; compatible upstreams ignore it.
          extraHeaders['anthropic-version'] ??= ANTHROPIC_VERSION;
          // `model` names the served model (`modelFamilyId`), so newer Claude models keep working
          // after Kilo clients change the system prompt, tools or history.
          dropThinkingBlocksOnPrefixMismatch({ model, request, extraHeaders });
          return;
        case 'vertex-anthropic':
          if (request.kind === 'messages')
            toGcpVertexAnthropicRequest({ model, request, extraHeaders });
          return;
        case 'vertex-mistral':
          // rawPredict takes the model from the URL but still requires it in the body.
          if (request.kind === 'chat_completions') toMistralChatCompletionsBody(request.body);
          return;
      }
    },
  };
}

const providersByDefinition = new WeakMap<ByokPrivateProviderDefinition, DirectByokProvider>();

/**
 * The direct BYOK provider of an organization's private provider key. Its models keep their listed ids,
 * and requests reach the upstream under each model's `internal_id`. It is built once per loaded
 * definition, so catalog lookups that cache per model list keep working.
 */
export function createByokPrivateProviderDirectProvider(
  providerId: ByokPrivateProviderId,
  definition: ByokPrivateProviderDefinition
): DirectByokProvider {
  let provider = providersByDefinition.get(definition);
  if (!provider) {
    provider = createProvider(providerId, definition);
    providersByDefinition.set(definition, provider);
  }
  return provider;
}
