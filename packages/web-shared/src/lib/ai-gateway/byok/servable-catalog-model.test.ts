import { beforeEach, describe, expect, test } from '@jest/globals';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  getVercelLanguageModelIdsFromDatabase,
  isValidOpenRouterModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isValidVercelModelId } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { isByokServableCatalogModelId, isKiloCatalogModelId } from './servable-catalog-model';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  isValidOpenRouterModelId: jest.fn(),
  getVercelLanguageModelIdsFromDatabase: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  isValidVercelModelId: jest.fn(),
}));

const OPENROUTER_IDS = new Set(['anthropic/claude-sonnet-4.6', 'vendor/model:free']);
const VERCEL_ONLY_IDS = new Set(['vendor/vercel-only']);

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(isValidOpenRouterModelId)
    .mockImplementation(async modelId => OPENROUTER_IDS.has(modelId));
  jest
    .mocked(isValidVercelModelId)
    .mockImplementation(async modelId => VERCEL_ONLY_IDS.has(modelId));
  jest
    .mocked(getVercelLanguageModelIdsFromDatabase)
    .mockResolvedValue(new Set(['vendor/vercel-only']));
});

describe('isKiloCatalogModelId', () => {
  test('admits OpenRouter ids and the ids of models only Vercel serves', async () => {
    await expect(isKiloCatalogModelId('anthropic/claude-sonnet-4.6')).resolves.toBe(true);
    await expect(isKiloCatalogModelId('vendor/vercel-only')).resolves.toBe(true);
    await expect(isKiloCatalogModelId('vendor/unknown')).resolves.toBe(false);
  });

  test('admits no Vercel-only id while the Vercel model list is unavailable', async () => {
    jest.mocked(getVercelLanguageModelIdsFromDatabase).mockResolvedValue(new Set());
    await expect(isKiloCatalogModelId('vendor/vercel-only')).resolves.toBe(false);
    expect(isValidVercelModelId).not.toHaveBeenCalled();
  });
});

describe('isByokServableCatalogModelId', () => {
  test('serves current catalog ids regardless of price', async () => {
    await expect(isByokServableCatalogModelId('anthropic/claude-sonnet-4.6')).resolves.toBe(true);
    await expect(isByokServableCatalogModelId('vendor/model:free')).resolves.toBe(true);
    await expect(isByokServableCatalogModelId('vendor/vercel-only')).resolves.toBe(true);
  });

  test.each([
    ['a retired id', 'vendor/retired'],
    ['the auto small free model', AUTO_SMALL_TARGET_MODELS.free],
  ])('never serves %s', async (_name, modelId) => {
    await expect(isByokServableCatalogModelId(modelId)).resolves.toBe(false);
  });

  test('does not resolve the internal Auto Small fallback to its paid target', async () => {
    await isByokServableCatalogModelId(AUTO_SMALL_TARGET_MODELS.free);
    expect(isValidOpenRouterModelId).not.toHaveBeenCalled();
  });
});
