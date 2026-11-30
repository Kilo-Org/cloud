import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getModelGateways } from '@kilocode/web-shared/lib/ai-gateway/providers/model-gateway-availability';
import type * as GatewayModelsCacheModule from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as MapModelIdToVercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof GatewayModelsCacheModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
  getVercelModelsMetadataFromDatabase: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  ...jest.requireActual<typeof MapModelIdToVercelModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
  ),
  getVercelModelIdOverrides: jest.fn(),
}));

function openRouterModels(models: Record<string, string[]>): GatewayModelMap {
  return Object.fromEntries(
    Object.entries(models).map(([id, outputModalities]) => [
      id,
      {
        id,
        name: id,
        architecture: { input_modalities: ['text'], output_modalities: outputModalities },
        endpoints: [],
      },
    ])
  ) as GatewayModelMap;
}

function vercelModels(models: Record<string, string>): GatewayModelMap {
  return Object.fromEntries(
    Object.entries(models).map(([id, type]) => [id, { id, name: id, type, endpoints: [] }])
  ) as GatewayModelMap;
}

describe('getModelGateways', () => {
  beforeEach(() => {
    jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue(
      openRouterModels({
        'anthropic/claude-opus-5': ['text'],
        'qwen/qwen3-max': ['text'],
        'acme/or-only': ['text'],
        'acme/image': ['image'],
        'openai/text-embedding-3-small': ['embeddings'],
        'acme/system-one': ['decisions'],
        'openai/whisper-1': ['transcription'],
        'acme/speech': ['speech'],
        'acme/rerank': ['rerank'],
      })
    );
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue(
      vercelModels({
        'anthropic/claude-opus-5': 'language',
        'alibaba/qwen3-max': 'language',
        'openai/text-embedding-3-small': 'embedding',
        'acme/system-one': 'evaluation',
        'acme/image': 'image',
      })
    );
  });

  it('lists both gateways when both serve the model', async () => {
    await expect(getModelGateways('anthropic/claude-opus-5')).resolves.toEqual([
      'vercel',
      'openrouter',
    ]);
  });

  it('maps the model ID to Vercel', async () => {
    await expect(getModelGateways('qwen/qwen3-max')).resolves.toEqual(['vercel', 'openrouter']);
  });

  it('lists only the gateways that serve the model', async () => {
    await expect(getModelGateways('acme/or-only')).resolves.toEqual(['openrouter']);
    await expect(getModelGateways('acme/image')).resolves.toEqual(['openrouter']);
    await expect(getModelGateways('acme/unknown')).resolves.toEqual([]);
  });

  it('lists the gateways of embedding and System One models', async () => {
    await expect(getModelGateways('openai/text-embedding-3-small')).resolves.toEqual([
      'vercel',
      'openrouter',
    ]);
    await expect(getModelGateways('acme/system-one')).resolves.toEqual(['vercel', 'openrouter']);
  });

  it('lists OpenRouter for transcription models', async () => {
    await expect(getModelGateways('openai/whisper-1')).resolves.toEqual(['openrouter']);
  });

  it('lists no gateway for model kinds the gateway does not serve', async () => {
    await expect(getModelGateways('acme/speech')).resolves.toEqual([]);
    await expect(getModelGateways('acme/rerank')).resolves.toEqual([]);
  });
});
