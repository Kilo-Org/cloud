// Client components import this module, so it must not import server-only code.
import {
  BYOK_PRIVATE_PROVIDER_REASONING_ENABLING_FORMATS,
  ByokPrivateBedrockEndpointSchema,
  ByokPrivateVertexEndpointSchema,
  ReasoningDetailsTransform,
  type ByokPrivateModel,
  type ByokPrivateProviderConnection,
  type ByokPrivateProviderDefinition,
  type ByokPrivateProviderReasoningFormat,
  type ByokPrivateStandardModel,
  type CustomLlmApiKind,
} from '@kilocode/db/schema-types';
import {
  AWS_BEDROCK_ENDPOINTS,
  getAwsBedrockResponseTransforms,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/bedrock';
import { appendByokPrivateProviderApiPath } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/api-path';
import type {
  GatewayChatApiKind,
  ProviderResponseTransforms,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';

/**
 * How requests reach the upstream.
 * - `standard`: the base URL plus `/chat/completions`, `/messages` or `/responses`, with the
 *   upstream model id as `model` in the body, or plus the model's `generateContent` path.
 * - `full-url`: a full request URL, for a provider that serves one API there.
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
  /** The APIs the model serves, default first. */
  apiKinds: GatewayChatApiKind[];
  upstreamModelId: string;
  /**
   * The API root and model's resource path for Gemini `generateContent`, when the gateway builds
   * the path instead of using a full URL.
   */
  generateContent: { baseUrl: string; model: string } | null;
  responseTransforms: ProviderResponseTransforms | null;
  sendPromptCacheKey: boolean;
  /** Chat Completions requests send `max_completion_tokens` instead of `max_tokens`. */
  renameMaxTokens: boolean;
  /**
   * Chat Completions requests drop the reasoning a client asks for: the model has no `reasoning`
   * flag, and its effective reasoning format turns reasoning on, which such models reject or
   * answer in a shape only that format maps.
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
  | 'upstreamModelId'
  | 'generateContent'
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

/** The resource path of a Gemini model under a Vertex AI location, for `generateContent`. */
export function getGcpVertexGeminiModelPath(modelId: string) {
  return `publishers/google/models/${modelId.startsWith('google/') ? modelId.slice('google/'.length) : modelId}`;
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
    sendPromptCacheKey: false,
    renameMaxTokens: false,
    dropsReasoning: false,
    upstreamModelId: model.internal_id,
    generateContent: null,
  });
  switch (definition.type) {
    case 'standard': {
      const standardModel: ByokPrivateStandardModel = model;
      const apiKinds = standardModel.api_kinds ?? definition.api_kinds;
      const reasoningFormat = standardModel.reasoning_format ?? definition.reasoning_format;
      const enablesReasoning =
        BYOK_PRIVATE_PROVIDER_REASONING_ENABLING_FORMATS.has(reasoningFormat);
      const skipsReasoning = enablesReasoning && model.flags?.includes('reasoning') !== true;
      return {
        baseUrl: definition.base_url,
        requestFormat: definition.disable_url_suffix ? 'full-url' : 'standard',
        apiKinds,
        upstreamModelId: model.internal_id,
        // Models without reasoning get the common `reasoning_content` handling instead.
        responseTransforms: skipsReasoning
          ? ReasoningDetailsTransform.ReasoningContent
          : toResponseTransforms(reasoningFormat),
        sendPromptCacheKey: standardModel.send_prompt_cache_key ?? definition.send_prompt_cache_key,
        renameMaxTokens:
          standardModel.send_max_completion_tokens ?? definition.send_max_completion_tokens,
        dropsReasoning: skipsReasoning,
        generateContent:
          !definition.disable_url_suffix && apiKinds.includes('generate_content')
            ? { baseUrl: definition.base_url, model: model.internal_id }
            : null,
      };
    }
    case 'bedrock': {
      const endpoint = ByokPrivateBedrockEndpointSchema.parse(
        'endpoint' in model ? model.endpoint : undefined
      );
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
      const endpoint = ByokPrivateVertexEndpointSchema.parse(
        'endpoint' in model ? model.endpoint : undefined
      );
      const openApi = getVertexOpenApiBaseUrl(project, location);
      switch (endpoint) {
        case 'openapi-chat-and-generate-content':
          return {
            ...fixed('chat_completions'),
            apiKinds: ['chat_completions', 'generate_content'],
            baseUrl: openApi,
            requestFormat: 'standard',
            upstreamModelId: toGcpVertexOpenApiModelId(model.internal_id),
            generateContent: {
              baseUrl: getVertexLocationBaseUrl(project, location),
              model: getGcpVertexGeminiModelPath(model.internal_id),
            },
            responseTransforms: ReasoningDetailsTransform.GeminiThought,
          };
        case 'openapi-chat':
          return {
            ...fixed('chat_completions'),
            baseUrl: openApi,
            requestFormat: 'standard',
            responseTransforms: ReasoningDetailsTransform.ReasoningContent,
          };
        case 'openapi-responses':
          return {
            ...fixed('responses'),
            baseUrl: openApi,
            requestFormat: 'standard',
            responseTransforms: null,
          };
        case 'raw-predict-messages':
          return {
            ...fixed('messages'),
            baseUrl: getVertexLocationBaseUrl(project, location),
            requestFormat: 'vertex-anthropic',
            responseTransforms: null,
          };
        case 'raw-predict-chat':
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
 * only, so adding a model on another Bedrock or Vertex AI endpoint keeps the credentials.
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
    case 'standard':
      return [connection.base_url];
  }
}

/** The API roots `definition`'s models send requests to, a subset of `getByokPrivateProviderBaseUrls`. */
export function getByokPrivateModelBaseUrls(definition: ByokPrivateProviderDefinition): string[] {
  return [
    ...new Set(
      definition.models.flatMap(model => {
        const route = getRouteConnection(definition, model);
        return route.generateContent
          ? [route.baseUrl, route.generateContent.baseUrl]
          : [route.baseUrl];
      })
    ),
  ];
}

/**
 * Where `GET …/models` lists the provider's models, or null where there is no such list: Vertex AI
 * has none, and a full request URL is no API root.
 */
export function getByokPrivateProviderModelsUrl(
  connection: ByokPrivateProviderConnection
): string | null {
  switch (connection.type) {
    case 'standard':
      return connection.disable_url_suffix
        ? null
        : appendByokPrivateProviderApiPath(connection.base_url, '/models');
    case 'bedrock':
      return `${AWS_BEDROCK_ENDPOINTS['mantle-chat'].url(connection.region)}/models`;
    case 'vertex':
      return null;
  }
}
