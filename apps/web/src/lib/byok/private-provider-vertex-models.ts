import { VERTEX_MODEL_ID_PATTERN, type ByokPrivateVertexEndpoint } from '@kilocode/db/schema-types';
import { toGcpVertexOpenApiModelId } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';
import { isGeminiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { isGrokModel } from '@kilocode/web-shared/lib/ai-gateway/providers/xai';
import {
  isUsableModelsDevModel,
  toRawModel,
  type ModelsDevModel,
  type ModelsDevProvider,
  type RawModel,
} from '@/lib/providers/direct-byok/models-dev';

const VERTEX_ANTHROPIC_SDK = '@ai-sdk/google-vertex/anthropic';
const VERTEX_MISTRAL_SDK = '@ai-sdk/mistral';
const VERTEX_OPENAI_COMPATIBLE_SDK = '@ai-sdk/openai-compatible';

type DiscoveredVertexModel = { raw: RawModel; endpoint: ByokPrivateVertexEndpoint };

/**
 * Gemini supports OpenAPI Chat Completions and native GenerateContent. Managed open and
 * partner models use Chat Completions, except Grok, which uses Responses so encrypted
 * reasoning round-trips. Claude uses Messages and Mistral its own Chat Completions,
 * both on `rawPredict` URLs. Returns null for publishers the gateway cannot call.
 */
function selectVertexEndpoint(model: ModelsDevModel): ByokPrivateVertexEndpoint | null {
  const npm = model.provider?.npm;
  if (npm === VERTEX_ANTHROPIC_SDK) return 'raw-predict-messages';
  if (npm === VERTEX_MISTRAL_SDK) return 'raw-predict-chat';
  if (npm && npm !== VERTEX_OPENAI_COMPATIBLE_SDK) return null;
  if (isGrokModel(model.id)) return 'openapi-responses';
  return isGeminiModel(model.id) ? 'openapi-chat-and-generate-content' : 'openapi-chat';
}

export type SelectedVertexModel = {
  model: ModelsDevModel;
  endpoint: ByokPrivateVertexEndpoint;
};

/**
 * Gemini keeps its models.dev id, which the gateway gives its publisher. The open and partner
 * models are stored as the OpenAI-compatible endpoint names them. Claude and Mistral ids become a
 * path segment of their `rawPredict` URLs, so they must match `VERTEX_MODEL_ID_PATTERN`.
 */
export function toVertexInternalId(
  modelId: string,
  endpoint: ByokPrivateVertexEndpoint
): string | null {
  switch (endpoint) {
    case 'openapi-chat-and-generate-content':
      return modelId;
    case 'openapi-chat':
    case 'openapi-responses':
      return toGcpVertexOpenApiModelId(modelId);
    case 'raw-predict-messages':
    case 'raw-predict-chat':
      return VERTEX_MODEL_ID_PATTERN.test(modelId) ? modelId : null;
  }
}

/** One usable Vertex AI model and the endpoint `selectVertexEndpoint` picks for it. */
export function selectGcpVertexModelsDevModels({
  models,
}: ModelsDevProvider): SelectedVertexModel[] {
  return Object.values(models)
    .filter(isUsableModelsDevModel)
    .flatMap(model => {
      const endpoint = selectVertexEndpoint(model);
      return endpoint ? [{ model, endpoint }] : [];
    });
}

/** One entry per usable Vertex AI model, on the endpoint `selectVertexEndpoint` picks. */
export function parseGcpVertexModelsDevModels(
  provider: ModelsDevProvider
): DiscoveredVertexModel[] {
  return selectGcpVertexModelsDevModels(provider).map(({ model, endpoint }) => ({
    raw: toRawModel(model),
    endpoint,
  }));
}
