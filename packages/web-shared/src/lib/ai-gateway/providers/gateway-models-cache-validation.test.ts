import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type * as UtilsServer from '@kilocode/web-shared/lib/utils.server';

const mockWarnExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof UtilsServer>('@kilocode/web-shared/lib/utils.server'),
  warnExceptInTest: (...args: unknown[]) => mockWarnExceptInTest(...args),
}));

import { ai_gateway_config } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { FAILURE_BACKOFF_MS } from '@kilocode/web-shared/lib/cached-fetch';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isValidOpenRouterModelId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  CACHE_TTL_MS,
  NO_METADATA_WARNING,
  clearStoredMetadata,
  gatewayModel,
  loadColdGatewayModelsCache,
  storeOpenRouterModels,
  textModel,
} from '../../../tests/helpers/gateway-models-cache.test-helpers';

function noMetadataWarningCount() {
  return mockWarnExceptInTest.mock.calls.filter(([message]) => message === NO_METADATA_WARNING)
    .length;
}

// The caches under test live at module scope, so each test starts a new cache window by moving
// the clock past the TTL instead of reloading the module.
const realDateNow = Date.now.bind(Date);
let clockOffsetMs = 0;

function startNextCacheWindow() {
  clockOffsetMs += CACHE_TTL_MS + 1;
}

beforeEach(async () => {
  await clearStoredMetadata();
  startNextCacheWindow();
  jest.spyOn(Date, 'now').mockImplementation(() => realDateNow() + clockOffsetMs);
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  mockWarnExceptInTest.mockClear();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
});

const REMOVED_LEGACY_ALIASES = [
  'claude-sonnet-5',
  'deepseek-v4-flash',
  'deepseek-v4-pro',
  'gpt-4o-mini',
  'gpt-5.6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'inclusionai/ling-3.0-flash-fin',
  'minimax-m3',
  'nvidia/nemotron-3.5-lightning-free',
  'qwen/qwen3.8-max',
  'anthropic/claude-haiku-4-5',
  'anthropic/claude-sonnet-4-5',
  'anthropic/claude-sonnet-4-6',
  'anthropic/claude-sonnet-5-20260630',
  'arcee-ai/trinity-large-thinking',
  'claude-sonnet-4',
  'claude-sonnet-4.5',
  'deepseek-v4-flash-0731',
  'gemini-2.5-flash-lite',
  'glm-5.1',
  'glm-5.2',
  'gpt-4.1-mini',
  'gpt-4o',
  'gpt-5.2',
  'gpt-5.2-codex',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.5',
  'kimi-k3',
  'mimo-v2.5',
  'minimax-m2.5',
  'minimax/minimax-m2.5-20260211',
  'minimax/minimax-m2.7-highspeed',
  'openai/o1',
  'openai/o3-mini',
  'openai/o4-mini',
  'poolside/laguna-s-2.1',
  'qwen/qwen3-next-80b-a3b-thinking',
  'step-3.5-flash',
  'zai/glm-5.3',
  'zai/glm-5.3-flash',
] as const;

const REMOVED_TRANSCRIPTION_ALIASES = [
  'openai/gpt-4o-mini-transcribe',
  'openai/gpt-4o-transcribe',
] as const;

describe('isValidOpenRouterModelId', () => {
  it('rejects all removed legacy aliases when absent from the catalog', async () => {
    await storeOpenRouterModels([textModel('openai/gpt-4o')]);

    const accepted: string[] = [];
    for (const modelId of REMOVED_LEGACY_ALIASES) {
      if (await isValidOpenRouterModelId(modelId)) accepted.push(modelId);
    }
    expect(accepted).toEqual([]);
  });

  it('rejects removed transcription aliases', async () => {
    await storeOpenRouterModels([textModel('openai/gpt-4o')]);

    const accepted: string[] = [];
    for (const modelId of REMOVED_TRANSCRIPTION_ALIASES) {
      if (await isValidOpenRouterModelId(modelId)) accepted.push(modelId);
    }
    expect(accepted).toEqual([]);
  });

  it('rejects other legacy aliases that are not retained', async () => {
    await storeOpenRouterModels([textModel('openai/gpt-4o')]);

    await expect(isValidOpenRouterModelId('gpt-4o-2024-08-06')).resolves.toBe(false);
  });

  it('accepts ids present in the database catalog', async () => {
    await storeOpenRouterModels([textModel('openai/gpt-4o')]);

    await expect(isValidOpenRouterModelId('openai/gpt-4o')).resolves.toBe(true);
  });

  it('accepts image-only models present in the database catalog', async () => {
    await storeOpenRouterModels([
      textModel('openai/gpt-4o'),
      gatewayModel({
        id: 'microsoft/mai-image-2.5',
        architecture: { output_modalities: ['image'] },
      }),
    ]);

    await expect(isValidOpenRouterModelId('microsoft/mai-image-2.5')).resolves.toBe(true);
  });

  it('rejects ids missing from a non-empty database catalog', async () => {
    await storeOpenRouterModels([textModel('openai/gpt-4o')]);

    await expect(isValidOpenRouterModelId('not-a-real-model')).resolves.toBe(false);
  });

  it('rejects System One models stored alongside language models', async () => {
    await storeOpenRouterModels([
      textModel('openai/gpt-4o'),
      gatewayModel({
        id: 'typesafe/jev-1.13',
        architecture: { output_modalities: ['decisions'] },
      }),
    ]);

    await expect(isValidOpenRouterModelId('typesafe/jev-1.13')).resolves.toBe(false);
  });

  it('fails open when a cold database has no model ids', async () => {
    const coldCache = await loadColdGatewayModelsCache();
    await expect(coldCache.isValidOpenRouterModelId('not-a-real-model')).resolves.toBe(true);
  });

  it('keeps the last good ids when the metadata row disappears', async () => {
    await storeOpenRouterModels([textModel('openai/gpt-4o')]);
    await expect(isValidOpenRouterModelId('openai/gpt-4o')).resolves.toBe(true);

    await clearStoredMetadata();
    startNextCacheWindow();

    await expect(isValidOpenRouterModelId('openai/gpt-4o')).resolves.toBe(true);
    await expect(isValidOpenRouterModelId('not-a-real-model')).resolves.toBe(false);
    expect(noMetadataWarningCount()).toBe(0);
  });

  it('warns once while metadata is empty on a cold database', async () => {
    const coldCache = await loadColdGatewayModelsCache();
    await expect(coldCache.isValidOpenRouterModelId('vendor/one')).resolves.toBe(true);
    await expect(coldCache.isValidOpenRouterModelId('vendor/two')).resolves.toBe(true);
    expect(noMetadataWarningCount()).toBe(1);
  });

  it('warns again after metadata recovers and a fresh cache starts empty', async () => {
    const coldCache = await loadColdGatewayModelsCache();
    await expect(coldCache.isValidOpenRouterModelId('vendor/missing')).resolves.toBe(true);
    expect(noMetadataWarningCount()).toBe(1);

    await storeOpenRouterModels([textModel('openai/gpt-4o')]);
    clockOffsetMs += FAILURE_BACKOFF_MS + 1;

    await expect(coldCache.isValidOpenRouterModelId('openai/gpt-4o')).resolves.toBe(true);
    expect(noMetadataWarningCount()).toBe(1);

    await clearStoredMetadata();
    const emptiedCache = await loadColdGatewayModelsCache();

    await expect(emptiedCache.isValidOpenRouterModelId('vendor/missing')).resolves.toBe(true);
    expect(noMetadataWarningCount()).toBe(2);
  });
});
