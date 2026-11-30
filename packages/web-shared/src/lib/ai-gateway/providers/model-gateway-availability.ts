import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

export type ModelGateway = 'vercel' | 'openrouter';

/** The Vercel model types the gateway routes to Vercel: chat, embeddings and System One. */
const VERCEL_SERVED_MODEL_TYPES: ReadonlySet<string> = new Set([
  'language',
  'embedding',
  'evaluation',
]);

/**
 * The OpenRouter output modalities the gateway serves: chat (text or images), embeddings, System
 * One decisions and transcriptions.
 */
const OPENROUTER_SERVED_OUTPUT_MODALITIES: ReadonlySet<string> = new Set([
  'text',
  'image',
  'embeddings',
  'decisions',
  'transcription',
]);

function servedOnVercel(model: GatewayModelWithEndpoints | undefined): boolean {
  return model?.type !== undefined && VERCEL_SERVED_MODEL_TYPES.has(model.type);
}

function servedOnOpenRouter(model: GatewayModelWithEndpoints | undefined): boolean {
  return (
    model?.architecture?.output_modalities.some(modality =>
      OPENROUTER_SERVED_OUTPUT_MODALITIES.has(modality)
    ) ?? false
  );
}

/** The gateways that serve the model on any of the gateway's endpoints. */
export async function getModelGateways(modelId: string): Promise<ModelGateway[]> {
  const [vercelModelId, vercelModels, openRouterModels] = await Promise.all([
    mapModelIdToVercel(modelId),
    getVercelModelsMetadataFromDatabase(),
    getOpenRouterModelsMetadataFromDatabase(),
  ]);

  return [
    ...(servedOnVercel(vercelModels[vercelModelId]) ? (['vercel'] as const) : []),
    ...(servedOnOpenRouter(openRouterModels[modelId]) ? (['openrouter'] as const) : []),
  ];
}
