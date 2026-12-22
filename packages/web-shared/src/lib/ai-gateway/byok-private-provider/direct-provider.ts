import {
  ReasoningDetailsTransform,
  isAllowedByokPrivateProviderHeaderName,
  type ByokPrivateProviderConnection,
  type ByokPrivateProviderCredentials,
  type ByokPrivateProviderDefinition,
  type ByokPrivateModel,
  type ByokPrivateProviderId,
} from '@kilocode/db/schema-types';
import {
  appendByokPrivateProviderApiPath,
  parseByokPrivateProviderCredentials,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import { applyMistralDefaultReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/mistral';
import { applyReasoningEffortMap } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-effort-map';
import {
  CHAT_API_PATHS,
  generateContentMethod,
} from '@kilocode/web-shared/lib/ai-gateway/providers/chat-api-paths';
import { removeConfiguredRequestFields } from '@kilocode/web-shared/lib/ai-gateway/providers/delete-at-path';
import {
  removeOverriddenClientEffort,
  removeUnsupportedFields,
} from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { getGoogleServiceAccountAccessToken } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account';
import {
  credentialHeaders,
  type DirectByokModel,
  type DirectByokProvider,
  type DirectByokUpstream,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import { ANTHROPIC_VERSION } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/request-headers';
import { dropThinkingBlocksOnPrefixMismatch } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/thinking-block-binding';
import {
  getGcpVertexRawPredictUrl,
  toGcpVertexAnthropicRequest,
  toMistralChatCompletionsBody,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/vertex';
import { getFallbackReasoningOptions } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-options';
import { replaceMaxTokensWithMaxCompletionTokens } from '@kilocode/web-shared/lib/ai-gateway/providers/openai';
import {
  getByokPrivateModelRoute,
  type ByokPrivateModelRoute,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';

export { ANTHROPIC_VERSION };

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

/** The stored credentials, which must be of the type the definition says they are. */
function parseCredentials(
  providerId: ByokPrivateProviderId,
  definition: ByokPrivateProviderDefinition,
  credential: string
): ByokPrivateProviderCredentials {
  const credentials = parseByokPrivateProviderCredentials(credential);
  if (credentials?.type !== definition.credentials_type) {
    throw new InvalidByokPrivateProviderCredentialsError(providerId);
  }
  return credentials;
}

/** A listed model of the private provider: its id is the one clients use after the provider id. */
function toDirectByokModel(model: ByokPrivateModel): DirectByokModel {
  return {
    id: model.id,
    name: model.name ?? model.id,
    flags: model.flags,
    ...(model.pricing && { pricing: model.pricing }),
    context_length: model.context_length,
    max_completion_tokens: model.max_completion_tokens,
    // In catalog mode the private provider serves each model under the catalog id it is named after.
    catalog_model_id: model.id,
    reasoning_options: model.flags?.includes('reasoning')
      ? (model.reasoning_options ??
        getFallbackReasoningOptions(model.id) ??
        getFallbackReasoningOptions(model.internal_id))
      : undefined,
  };
}

/**
 * Where requests for a model go. A Vertex AI request format puts the upstream model id and the
 * streaming mode in the path, and a base URL with a query gets each path inserted before the query.
 * In those cases and for a full request URL, the gateway merges the client's query into the URL, as
 * it does for custom LLMs. Every URL keeps the base URL's origin.
 */
function getByokPrivateModelUpstreamUrls(
  route: ByokPrivateModelRoute,
  stream: boolean
): Pick<DirectByokUpstream, 'apiUrl' | 'apiUrlOverrides' | 'disableUrlSuffix'> {
  const { baseUrl } = route;
  switch (route.requestFormat) {
    case 'vertex-anthropic':
    case 'vertex-mistral': {
      const publisher = route.requestFormat === 'vertex-anthropic' ? 'anthropic' : 'mistralai';
      return {
        apiUrl: getGcpVertexRawPredictUrl(baseUrl, publisher, route.upstreamModelId, stream),
        apiUrlOverrides: {},
        disableUrlSuffix: true,
      };
    }
    case 'full-url': {
      // A native Gemini URL fixes the model, but the request still determines the method.
      const apiUrl =
        route.apiKinds[0] === 'generate_content'
          ? baseUrl.replace(
              /:(?:streamGenerateContent|generateContent)$/,
              `:${generateContentMethod(stream)}`
            )
          : baseUrl;
      return { apiUrl, apiUrlOverrides: {}, disableUrlSuffix: true };
    }
    case 'standard':
      if (!baseUrl.includes('?')) {
        return {
          apiUrl: baseUrl,
          apiUrlOverrides: route.generateContent
            ? { generate_content: route.generateContent.baseUrl }
            : {},
          disableUrlSuffix: false,
        };
      }
      return {
        apiUrl: baseUrl,
        apiUrlOverrides: {
          chat_completions: appendByokPrivateProviderApiPath(
            baseUrl,
            CHAT_API_PATHS.chat_completions
          ),
          messages: appendByokPrivateProviderApiPath(baseUrl, CHAT_API_PATHS.messages),
          responses: appendByokPrivateProviderApiPath(baseUrl, CHAT_API_PATHS.responses),
        },
        disableUrlSuffix: true,
      };
  }
}

/**
 * Sets the configured headers, replacing any the gateway set under the same name in another case,
 * except that `anthropic-beta` flags are added to the gateway's. Recheck reserved names here
 * so extra metadata cannot replace the gateway's credentials or change the request destination.
 */
function applyExtraHeaders(
  extraHeaders: Record<string, string>,
  configured: Record<string, string> | undefined
) {
  for (const [name, value] of Object.entries(configured ?? {})) {
    if (!isAllowedByokPrivateProviderHeaderName(name)) continue;
    const lower = name.toLowerCase();
    if (lower === 'anthropic-beta' || lower === 'x-anthropic-beta') {
      extraHeaders[lower] = [extraHeaders[lower], value].filter(Boolean).join(',');
      continue;
    }
    for (const existing of Object.keys(extraHeaders)) {
      if (existing.toLowerCase() === lower) delete extraHeaders[existing];
    }
    extraHeaders[lower] = value;
  }
}

export type ByokPrivateProviderUpstreamAuth = Pick<
  DirectByokUpstream,
  'apiKey' | 'apiKeyHeader' | 'awsBedrock'
>;

/**
 * The upstream authentication for private provider credentials. AWS access keys sign for the
 * region of a Bedrock connection, and are refused for any other.
 */
export async function resolveByokPrivateProviderUpstreamAuth(
  credentials: ByokPrivateProviderCredentials,
  connection: Pick<ByokPrivateProviderConnection, 'type'> & { region?: string }
): Promise<ByokPrivateProviderUpstreamAuth> {
  switch (credentials.type) {
    case 'api_key':
      return { apiKey: credentials.api_key, apiKeyHeader: null };
    case 'x-api-key':
      return { apiKey: credentials.api_key, apiKeyHeader: 'x-api-key' };
    case 'service_account':
      return {
        apiKey: await getGoogleServiceAccountAccessToken({
          client_email: credentials.client_email,
          private_key: credentials.private_key,
        }),
        apiKeyHeader: null,
      };
    case 'aws_bedrock':
      if (connection.type !== 'bedrock' || !connection.region) {
        throw new Error('AWS access keys need an Amazon Bedrock region');
      }
      return {
        apiKey: '',
        apiKeyHeader: null,
        awsBedrock: { ...credentials, region: connection.region },
      };
  }
}

type ServedModel = { model: ByokPrivateModel; route: ByokPrivateModelRoute };

function createProvider(
  providerId: ByokPrivateProviderId,
  definition: ByokPrivateProviderDefinition
): DirectByokProvider {
  const servedModels = new Map<string, ServedModel>(
    definition.models.map(model => [
      model.id,
      { model, route: getByokPrivateModelRoute(definition, model) },
    ])
  );
  const models = definition.models.map(toDirectByokModel);
  const served = ({ id }: Pick<DirectByokModel, 'id'>) => {
    const entry = servedModels.get(id);
    if (!entry) throw new Error(`Private provider ${providerId} has no model ${id}`);
    return entry;
  };
  return {
    id: providerId,
    private_provider: { name: definition.name },
    models: async () => models,
    upstreamModelId: model => served(model).route.upstreamModelId,
    getModelChatApi: model => served(model).route.apiKinds[0],
    getModelChatApis: model => served(model).route.apiKinds,
    catalogModeOverride: model => servedModels.get(model.id)?.model.serve_catalog_models,
    chatCompletionsHeaders: credentialHeaders,
    async resolveUpstream({ credential, model, stream }) {
      const { route } = served(model);
      return {
        ...getByokPrivateModelUpstreamUrls(route, stream),
        ...(await resolveByokPrivateProviderUpstreamAuth(
          parseCredentials(providerId, definition, credential),
          definition
        )),
        supportedChatApis: route.apiKinds,
        responseTransforms: route.responseTransforms,
      };
    },
    transformRequest({ model, request, extraHeaders, directByokModel }) {
      const { route, model: privateModel } = served(directByokModel);
      // Rename before applying request options, so they can still remove or set either field.
      if (route.renameMaxTokens && request.kind === 'chat_completions') {
        replaceMaxTokensWithMaxCompletionTokens(request.body);
      }
      if (route.dropsReasoning && request.kind === 'chat_completions') {
        removeUnsupportedFields(
          request.body,
          ['reasoning', 'reasoning_effort'],
          'private-provider'
        );
      }
      const body = request.body as Record<string, unknown>;
      // So the effort map sees the effort Mistral thinking would otherwise default to.
      if (route.responseTransforms === ReasoningDetailsTransform.MistralThinking) {
        applyMistralDefaultReasoningEffort(request);
      }
      applyReasoningEffortMap(request, route.reasoningEffortMap);
      removeConfiguredRequestFields(body, route.removeFromBody);
      if (route.responseTransforms) removeOverriddenClientEffort(request, route.extraBody);
      // A copy, so later request transforms never change the loaded definition.
      if (route.extraBody) Object.assign(body, structuredClone(route.extraBody));
      // Keep Gemini's thought signature transform, but don't request thoughts by default on
      // models without reasoning. Vertex rejects include_thoughts when thinking is disabled.
      if (
        request.kind === 'chat_completions' &&
        route.responseTransforms === ReasoningDetailsTransform.GeminiThought &&
        !privateModel.flags?.includes('reasoning') &&
        request.body.reasoning === undefined &&
        request.body.reasoning_effort === undefined
      ) {
        request.body.reasoning_effort = 'none';
      }
      // An organization's upstream has no use for the user and session ids Kilo adds. This runs
      // after `extra_body`, so the fields it removes always stay removed.
      removeTrackingIds(body);
      // Only Chat Completions and Responses define the field.
      if (
        !route.sendPromptCacheKey ||
        request.kind === 'messages' ||
        request.kind === 'generate_content'
      ) {
        delete body.prompt_cache_key;
      }
      if (request.kind === 'generate_content' && route.generateContent) {
        request.body.model = route.generateContent.model;
      }
      switch (route.requestFormat) {
        case 'standard':
        case 'full-url':
          if (request.kind === 'messages') {
            extraHeaders['anthropic-version'] ??= ANTHROPIC_VERSION;
            dropThinkingBlocksOnPrefixMismatch({ model, request, extraHeaders });
          }
          break;
        case 'vertex-anthropic':
          if (request.kind === 'messages') {
            toGcpVertexAnthropicRequest({ model, request, extraHeaders });
          }
          break;
        case 'vertex-mistral':
          // rawPredict takes the model from the URL but still requires it in the body.
          if (request.kind === 'chat_completions') toMistralChatCompletionsBody(request.body);
          break;
      }
      applyExtraHeaders(extraHeaders, route.extraHeaders);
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
