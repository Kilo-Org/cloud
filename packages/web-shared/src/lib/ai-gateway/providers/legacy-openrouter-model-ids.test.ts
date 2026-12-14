import { beforeEach, expect, it } from '@jest/globals';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { legacyModelResponse } from './legacy-openrouter-model-ids';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/utils.server'),
  warnExceptInTest: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  isCustomLlm: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache');
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
  ),
  getVercelModelIdOverrides: jest.fn(),
}));

const model = 'openai/gpt-4o-mini';
const alias = 'gpt-4o-mini';

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(isCustomLlm).mockResolvedValue(false);
  jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({
    [model]: { id: model, name: 'OpenAI: GPT-4o mini', endpoints: [] },
  });
  jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({
    [model]: {
      id: model,
      name: 'GPT-4o mini',
      type: 'language',
      context_window: 128000,
      pricing: { input: '0.000001', output: '0.000002' },
      modalities: { input: ['text'], output: ['text'] },
      endpoints: [],
    },
  });
  jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map([[alias, model]]));
});

it('does not mistake a stale override for a catalog listing', async () => {
  expect((await legacyModelResponse(alias))?.status).toBe(404);
  expect(warnExceptInTest).toHaveBeenCalledTimes(1);
  expect(warnExceptInTest).toHaveBeenCalledWith(expect.stringContaining('legacyModelResponse'), {
    modelId: alias,
    replacement: model,
  });
});

it('defers to OpenRouter if a retired ID is listed again', async () => {
  jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({
    [alias]: { id: alias, name: 'GPT-4o mini', endpoints: [] },
  });
  expect(await legacyModelResponse(alias)).toBeNull();
  expect(warnExceptInTest).not.toHaveBeenCalled();
});

it('rechecks a Vercel-only listing when either its overrides or its metadata change', async () => {
  jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({
    'vendor/other': { id: 'vendor/other', name: 'Vendor: Other', endpoints: [] },
  });
  expect(await legacyModelResponse(alias)).toBeNull();
  jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
  expect((await legacyModelResponse(alias))?.status).toBe(404);
  jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map([[alias, model]]));
  expect(await legacyModelResponse(alias)).toBeNull();
  jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({});
  expect((await legacyModelResponse(alias))?.status).toBe(404);
});

it('defers to a custom LLM that claims a retired ID', async () => {
  jest.mocked(isCustomLlm).mockResolvedValue(true);
  expect(await legacyModelResponse(alias)).toBeNull();
});

it('skips catalog reads for ordinary IDs, aliases and free variants', async () => {
  for (const id of [
    model,
    'other-model',
    '~openai/gpt-latest',
    'nvidia/nemotron-3.5-lightning:free',
    'deepseek-v4-flash',
    'constructor',
  ]) {
    expect(await legacyModelResponse(id)).toBeNull();
  }
  expect(getOpenRouterModelsMetadataFromDatabase).not.toHaveBeenCalled();
  expect(getVercelModelsMetadataFromDatabase).not.toHaveBeenCalled();
  expect(isCustomLlm).not.toHaveBeenCalled();
});
