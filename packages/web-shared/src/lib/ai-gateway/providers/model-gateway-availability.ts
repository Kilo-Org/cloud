import { findCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getKiloEmbeddingModelCatalogFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import {
  getOpenRouterChatModelIdsFromDatabase,
  getOpenRouterSystemOneModelIdsFromDatabase,
  getVercelLanguageModelIdsFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isVercelNonChatModel } from '@kilocode/web-shared/lib/ai-gateway/providers/non-chat-routes';
import { getOpenRouterTranscriptionModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

/** `direct` is a custom LLM, which Kilo calls at its own upstream rather than through a gateway. */
export type ModelGateway = 'vercel' | 'openrouter' | 'direct';

async function isOpenRouterTranscriptionModel(modelId: string): Promise<boolean> {
  const { data } = await getOpenRouterTranscriptionModels();
  return data.some(model => model.id === modelId);
}

async function isOpenRouterEmbeddingModel(modelId: string): Promise<boolean> {
  const catalog = await getKiloEmbeddingModelCatalogFromDatabase();
  return catalog?.models.some(model => model.id === modelId) ?? false;
}

async function servedOnVercel(modelId: string): Promise<boolean> {
  const [vercelModelId, languageModelIds, isEmbedding, isSystemOne] = await Promise.all([
    mapModelIdToVercel(modelId),
    getVercelLanguageModelIdsFromDatabase(),
    isVercelNonChatModel(modelId, 'embedding'),
    isVercelNonChatModel(modelId, 'evaluation'),
  ]);
  return languageModelIds.has(vercelModelId) || isEmbedding || isSystemOne;
}

async function servedOnOpenRouter(modelId: string): Promise<boolean> {
  const [chatModelIds, systemOneModelIds, isEmbedding, isTranscription] = await Promise.all([
    getOpenRouterChatModelIdsFromDatabase(),
    getOpenRouterSystemOneModelIdsFromDatabase(),
    isOpenRouterEmbeddingModel(modelId),
    isOpenRouterTranscriptionModel(modelId),
  ]);
  return (
    chatModelIds.has(modelId) || systemOneModelIds.has(modelId) || isEmbedding || isTranscription
  );
}

/**
 * The gateways that serve the model on any of the gateway's endpoints: chat, embeddings, System One
 * and transcriptions. A custom LLM owns its id, so it is never served through a gateway even when
 * one lists the same id.
 */
export async function getModelGateways(modelId: string): Promise<ModelGateway[]> {
  const [customLlm, vercel, openRouter] = await Promise.all([
    findCustomLlm(modelId),
    servedOnVercel(modelId),
    servedOnOpenRouter(modelId),
  ]);
  if (customLlm) return ['direct'];
  return [
    ...(vercel ? (['vercel'] as const) : []),
    ...(openRouter ? (['openrouter'] as const) : []),
  ];
}
