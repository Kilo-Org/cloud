// Client components import this module, so it must not import server-only code.
import {
  ReasoningDetailsTransform,
  type ByokPrivateModel,
  type ByokPrivateProviderConnection,
  type ByokPrivateProviderDefinition,
  type ByokPrivateProviderReasoningFormat,
  type CustomLlmApiKind,
} from '@kilocode/db/schema-types';
import {
  AWS_BEDROCK_ENDPOINTS,
  getAwsBedrockResponseTransforms,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/bedrock';
import { appendByokPrivateProviderApiPath } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/api-path';
import type { ProviderResponseTransforms } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

/**
 * How requests reach the upstream.
 * - `standard`: the base URL plus `/chat/completions`, `/messages` or `/responses`, with the
 *   upstream model id as `model` in the body.
 * - `full-url`: the base URL itself, for a provider that serves one API there.
 * - `vertex-anthropic`, `vertex-mistral`: Vertex AI's `rawPredict` URLs of Claude and Mistral
 *   models, `<base URL>/publishers/<anthropic|mistralai>/models/<upstream model id>:rawPredict`,
 *   in Anthropic Messages or Mistral Chat Completions format.
 */
export type ByokPrivateRequestFormat =
  | 'standard'
  | 'full-url'
  | 'vertex-anthropic'
  | 'vertex-mistral';

/** Everything requests for one private model need, derived from the provider type and the model. */
export type ByokPrivateModelRoute = {
  /** The API root; the saved credentials are sent to its origin. */
  baseUrl: string;
  requestFormat: ByokPrivateRequestFormat;
  apiKinds: CustomLlmApiKind[];
  /** The API clients use. */
  clientApiKind: CustomLlmApiKind;
  upstreamModelId: string;
  responseTransforms: ProviderResponseTransforms | null;
  sendPromptCacheKey: boolean;
  /**
   * Chat Completions requests send `max_completion_tokens` instead of `max_tokens`, which OpenAI's
   * and Azure's reasoning models reject.
   */
  renameMaxTokens: boolean;
  /**
   * Chat Completions requests drop the reasoning a client asks for. Mistral answers it with
   * thinking chunks that only the Mistral thinking format, which its reasoning models use, maps.
   */
  dropsReasoning: boolean;
  extraHeaders: Record<string, string> | undefined;
  extraBody: Record<string, unknown> | undefined;
  removeFromBody: string[] | undefined;
  reasoningEffortMap: ByokPrivateModel['reasoning_effort_map'];
};

type RouteConnection = Pick<
  ByokPrivateModelRoute,
  | 'baseUrl'
  | 'requestFormat'
  | 'apiKinds'
  | 'clientApiKind'
  | 'upstreamModelId'
  | 'responseTransforms'
  | 'sendPromptCacheKey'
  | 'renameMaxTokens'
  | 'dropsReasoning'
>;

/** The Vertex AI API root of a project and location: `…/v1/projects/<project>/locations/<location>`. */
export function getVertexLocationBaseUrl(project: string, location: string): string {
  const host =
    location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${project}/locations/${location}`;
}

/** Vertex AI's OpenAI-compatible endpoint, which serves Gemini and the open and partner models. */
export function getVertexOpenApiBaseUrl(project: string, location: string): string {
  return `${getVertexLocationBaseUrl(project, location)}/endpoints/openapi`;
}

/** Gemini models are named without a publisher; the OpenAI-compatible endpoint needs one. */
export function toGcpVertexOpenApiModelId(modelId: string) {
  return modelId.includes('/') ? modelId : `google/${modelId}`;
}

function toResponseTransforms(
  format: ByokPrivateProviderReasoningFormat
): ProviderResponseTransforms | null {
  return format === 'reasoning-details' ? null : format;
}

function getRouteConnection(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): RouteConnection {
  const fixed = (apiKind: CustomLlmApiKind) => ({
    apiKinds: [apiKind],
    clientApiKind: apiKind,
    sendPromptCacheKey: false,
    renameMaxTokens: false,
    dropsReasoning: false,
    upstreamModelId: model.internal_id,
  });
  switch (definition.type) {
    case 'openai-compatible':
    case 'azure':
    case 'custom':
      return {
        baseUrl: definition.base_url,
        requestFormat:
          definition.type === 'custom' && definition.disable_url_suffix ? 'full-url' : 'standard',
        apiKinds: definition.api_kinds,
        clientApiKind: definition.client_api,
        upstreamModelId: model.internal_id,
        responseTransforms: toResponseTransforms(definition.reasoning_format),
        sendPromptCacheKey: definition.send_prompt_cache_key,
        renameMaxTokens: definition.type !== 'custom',
        dropsReasoning: false,
      };
    case 'anthropic-compatible':
      return {
        ...fixed('messages'),
        baseUrl: definition.base_url,
        requestFormat: 'standard',
        responseTransforms: null,
      };
    case 'mistral': {
      // The thinking format turns reasoning on, which Mistral's other models reject.
      const reasoning = model.flags?.includes('reasoning') === true;
      return {
        ...fixed('chat_completions'),
        baseUrl: definition.base_url,
        requestFormat: 'standard',
        responseTransforms: reasoning
          ? ReasoningDetailsTransform.MistralThinking
          : ReasoningDetailsTransform.ReasoningContent,
        dropsReasoning: !reasoning,
      };
    }
    case 'bedrock': {
      const endpoint = 'endpoint' in model ? model.endpoint : 'mantle-chat';
      const { api, url } = AWS_BEDROCK_ENDPOINTS[endpoint];
      return {
        ...fixed(api),
        baseUrl: url(definition.region),
        requestFormat: 'standard',
        responseTransforms: getAwsBedrockResponseTransforms(endpoint, model.internal_id),
      };
    }
    case 'vertex': {
      const { project, location } = definition;
      const family = 'family' in model ? model.family : 'other';
      const openApi = getVertexOpenApiBaseUrl(project, location);
      switch (family) {
        case 'gemini':
          return {
            ...fixed('chat_completions'),
            baseUrl: openApi,
            requestFormat: 'standard',
            upstreamModelId: toGcpVertexOpenApiModelId(model.internal_id),
            responseTransforms: ReasoningDetailsTransform.GeminiThought,
          };
        case 'other':
          return {
            ...fixed('chat_completions'),
            baseUrl: openApi,
            requestFormat: 'standard',
            responseTransforms: ReasoningDetailsTransform.ReasoningContent,
          };
        case 'other-responses':
          return {
            ...fixed('responses'),
            baseUrl: openApi,
            requestFormat: 'standard',
            responseTransforms: null,
          };
        case 'claude':
          return {
            ...fixed('messages'),
            baseUrl: getVertexLocationBaseUrl(project, location),
            requestFormat: 'vertex-anthropic',
            responseTransforms: null,
          };
        case 'mistral':
          return {
            ...fixed('chat_completions'),
            baseUrl: getVertexLocationBaseUrl(project, location),
            requestFormat: 'vertex-mistral',
            // rawPredict returns Mistral's reasoning as is.
            responseTransforms: null,
          };
      }
    }
  }
}

/** The route of `model`, one of `definition`'s models; a model's request options replace the provider's. */
export function getByokPrivateModelRoute(
  definition: ByokPrivateProviderDefinition,
  model: ByokPrivateModel
): ByokPrivateModelRoute {
  return {
    ...getRouteConnection(definition, model),
    extraHeaders: model.extra_headers ?? definition.extra_headers,
    extraBody: model.extra_body ?? definition.extra_body,
    removeFromBody: model.remove_from_body ?? definition.remove_from_body,
    reasoningEffortMap: model.reasoning_effort_map ?? definition.reasoning_effort_map,
  };
}

/**
 * Every API root of `connection`, which its saved credentials may be sent to: the base URL, or
 * every Bedrock endpoint of the region, or the Vertex AI location. It depends on the connection
 * only, so adding a model on another Bedrock endpoint or Vertex AI family keeps the credentials.
 */
export function getByokPrivateProviderBaseUrls(
  connection: ByokPrivateProviderConnection
): string[] {
  switch (connection.type) {
    case 'bedrock':
      return [
        ...new Set(
          Object.values(AWS_BEDROCK_ENDPOINTS).map(endpoint => endpoint.url(connection.region))
        ),
      ];
    case 'vertex':
      return [
        getVertexLocationBaseUrl(connection.project, connection.location),
        getVertexOpenApiBaseUrl(connection.project, connection.location),
      ];
    default:
      return [connection.base_url];
  }
}

/** The API roots `definition`'s models send requests to, a subset of `getByokPrivateProviderBaseUrls`. */
export function getByokPrivateModelBaseUrls(definition: ByokPrivateProviderDefinition): string[] {
  return [
    ...new Set(definition.models.map(model => getRouteConnection(definition, model).baseUrl)),
  ];
}

/**
 * Where `GET …/models` lists the models requests can use, or null for provider types without such
 * a list: Azure lists its base catalog rather than the resource's deployments, Vertex AI has none,
 * and a full request URL is no API root.
 */
export function getByokPrivateProviderModelsUrl(
  connection: ByokPrivateProviderConnection
): string | null {
  switch (connection.type) {
    case 'openai-compatible':
    case 'anthropic-compatible':
    case 'mistral':
      return appendByokPrivateProviderApiPath(connection.base_url, '/models');
    case 'custom':
      return connection.disable_url_suffix
        ? null
        : appendByokPrivateProviderApiPath(connection.base_url, '/models');
    case 'bedrock':
      return `${AWS_BEDROCK_ENDPOINTS['mantle-chat'].url(connection.region)}/models`;
    case 'azure':
    case 'vertex':
      return null;
  }
}
