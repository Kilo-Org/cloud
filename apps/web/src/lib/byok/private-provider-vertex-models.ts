import { VERTEX_MODEL_ID_PATTERN, type ByokPrivateVertexEndpoint } from '@kilocode/db/schema-types';
import { toGcpVertexOpenApiModelId } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';
import {
  isUsableModelsDevModel,
  type ModelsDevModel,
  type ModelsDevProvider,
} from '@/lib/providers/direct-byok/models-dev';
import { selectVertexEndpoint } from './private-provider-endpoint';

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
