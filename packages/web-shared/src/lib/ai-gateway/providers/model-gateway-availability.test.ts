import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  findCustomLlm,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getOpenRouterEmbeddingModelCatalogFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import {
  getOpenRouterChatModelIdsFromDatabase,
  getOpenRouterSystemOneModelIdsFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { getOpenRouterTranscriptionModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getModelGateways } from '@kilocode/web-shared/lib/ai-gateway/providers/model-gateway-availability';
import type * as GatewayModelsCacheModule from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as MapModelIdToVercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  findCustomLlm: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models', () => ({
  getOpenRouterEmbeddingModelCatalogFromDatabase: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getOpenRouterTranscriptionModels: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof GatewayModelsCacheModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterChatModelIdsFromDatabase: jest.fn(),
  getOpenRouterSystemOneModelIdsFromDatabase: jest.fn(),
  getVercelModelsMetadataFromDatabase: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  ...jest.requireActual<typeof MapModelIdToVercelModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
  ),
  getVercelModelIdOverrides: jest.fn(),
}));

function vercelModels(models: Record<string, string>): GatewayModelMap {
  return Object.fromEntries(
    Object.entries(models).map(([id, type]) => [id, { id, name: id, type, endpoints: [] }])
  ) as GatewayModelMap;
}

describe('getModelGateways', () => {
  beforeEach(() => {
    jest.mocked(findCustomLlm).mockResolvedValue(null);
    jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
    jest
      .mocked(getOpenRouterChatModelIdsFromDatabase)
      .mockResolvedValue(new Set(['anthropic/claude-opus-5', 'qwen/qwen3-max', 'acme/or-only']));
    jest
      .mocked(getOpenRouterSystemOneModelIdsFromDatabase)
      .mockResolvedValue(new Set(['typesafe/jev-1.16']));
    jest.mocked(getOpenRouterEmbeddingModelCatalogFromDatabase).mockResolvedValue({
      defaultModel: 'openai/text-embedding-3-small',
      models: [
        { id: 'openai/text-embedding-3-small', name: 'Embedding', scoreThreshold: 0.35 },
        { id: 'cohere/embed-5-fast', name: 'Embed 5 Fast', scoreThreshold: 0.35 },
        { id: 'acme/or-embedding', name: 'OpenRouter-only embedding', scoreThreshold: 0.35 },
      ],
      aliases: {},
    });
    jest.mocked(getOpenRouterTranscriptionModels).mockResolvedValue({
      data: [{ id: 'openai/whisper-1' }],
    } as OpenRouterModelsResponse);
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue(
      vercelModels({
        'anthropic/claude-opus-5': 'language',
        'alibaba/qwen3-max': 'language',
        'openai/text-embedding-3-small': 'embedding',
        'cohere/embed-v5.0-fast': 'embedding',
        'typesafe-ai/jev-1.16.0': 'evaluation',
      })
    );
  });

  it('lists both gateways when both serve the model', async () => {
    await expect(getModelGateways('anthropic/claude-opus-5')).resolves.toEqual([
      'vercel',
      'openrouter',
    ]);
  });

  it('fetches the Vercel metadata once per check', async () => {
    jest.mocked(getVercelModelsMetadataFromDatabase).mockClear();
    await getModelGateways('anthropic/claude-opus-5');
    expect(getVercelModelsMetadataFromDatabase).toHaveBeenCalledTimes(1);
  });

  it('maps the model ID to Vercel', async () => {
    await expect(getModelGateways('qwen/qwen3-max')).resolves.toEqual(['vercel', 'openrouter']);
  });

  it('lists only the gateways that serve the model', async () => {
    await expect(getModelGateways('acme/or-only')).resolves.toEqual(['openrouter']);
    await expect(getModelGateways('acme/or-embedding')).resolves.toEqual(['openrouter']);
    await expect(getModelGateways('acme/unknown')).resolves.toEqual([]);
  });

  it('lists the gateways of embedding and System One models', async () => {
    await expect(getModelGateways('openai/text-embedding-3-small')).resolves.toEqual([
      'vercel',
      'openrouter',
    ]);
    await expect(getModelGateways('cohere/embed-5-fast')).resolves.toEqual([
      'vercel',
      'openrouter',
    ]);
    await expect(getModelGateways('typesafe/jev-1.16')).resolves.toEqual(['vercel', 'openrouter']);
  });

  it('lists OpenRouter for transcription models', async () => {
    await expect(getModelGateways('openai/whisper-1')).resolves.toEqual(['openrouter']);
  });

  it('lists only a direct connection for a custom LLM, even when a gateway lists its id', async () => {
    jest.mocked(findCustomLlm).mockResolvedValue({ public_id: 'acme/or-only' } as CustomLlm);

    await expect(getModelGateways('acme/or-only')).resolves.toEqual(['direct']);
  });
});
