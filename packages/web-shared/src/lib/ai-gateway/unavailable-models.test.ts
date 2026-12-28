import { beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  familyHasUnavailableFreeModel,
  getConfiguredUnavailableModelIdSet,
  getUnavailableModelIds,
  isConfiguredUnavailableModel,
  isUnavailableModel,
  readUnavailableModelIds,
} from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';

beforeAll(async () => {
  await cleanupDbForTest();
  await db.insert(ai_gateway_config).values({
    unavailable_models: {
      models: [
        'apodex/apodex-1.1-mini:free',
        'google/gemma-4-31b-it:free',
        'qwen/qwen3.8-27b:free',
        'example/region-restricted',
      ],
    },
  });
});

describe('unavailable models', () => {
  test("always includes Auto Small's internal free fallback alongside the stored list", async () => {
    expect([...(await getUnavailableModelIds())]).toEqual([
      AUTO_SMALL_TARGET_MODELS.free,
      'apodex/apodex-1.1-mini:free',
      'google/gemma-4-31b-it:free',
      'qwen/qwen3.8-27b:free',
      'example/region-restricted',
    ]);
  });

  test('keeps exact matching for request rejection', async () => {
    expect(await isUnavailableModel('apodex/apodex-1.1-mini:free')).toBe(true);
    expect(await isUnavailableModel('apodex/apodex-1.1-mini')).toBe(false);
    expect(await isUnavailableModel(AUTO_SMALL_TARGET_MODELS.free)).toBe(true);
    expect(await isUnavailableModel(AUTO_SMALL_TARGET_MODELS.paid[0])).toBe(false);
    expect(await isUnavailableModel('google/gemma-4-31b-it:free')).toBe(true);
    expect(await isUnavailableModel('google/gemma-4-31b-it')).toBe(false);
    expect(await isUnavailableModel('qwen/qwen3.8-27b:free')).toBe(true);
    expect(await isUnavailableModel('qwen/qwen3.8-27b')).toBe(false);
    expect(await isUnavailableModel('example/region-restricted')).toBe(true);
    expect(await isUnavailableModel('openai/gpt-oss-20b:free')).toBe(false);
  });

  test.each(['free', 'online', 'nitro', 'free:online'])(
    'deliberately does not block the :%s variant of a bare unavailable entry',
    async variant => {
      const modelId = `example/region-restricted:${variant}`;
      expect(await isUnavailableModel(modelId)).toBe(false);
      expect(await isConfiguredUnavailableModel(modelId)).toBe(false);
    }
  );

  test("excludes Auto Small's internal free fallback from operator-configured unavailable models", async () => {
    expect([...(await getConfiguredUnavailableModelIdSet())]).toEqual([
      'apodex/apodex-1.1-mini:free',
      'google/gemma-4-31b-it:free',
      'qwen/qwen3.8-27b:free',
      'example/region-restricted',
    ]);
    expect(await isConfiguredUnavailableModel(AUTO_SMALL_TARGET_MODELS.free)).toBe(false);
    expect(await isConfiguredUnavailableModel('example/region-restricted')).toBe(true);
  });
});

describe('familyHasUnavailableFreeModel', () => {
  const unavailableModelIds = new Set([
    'apodex/apodex-1.1-mini:free',
    'google/gemma-4-31b-it:free',
    'qwen/qwen3.8-27b:free',
    'example/region-restricted',
  ]);

  test.each([
    'apodex/apodex-1.1-mini:free',
    'apodex/apodex-1.1-mini',
    'google/gemma-4-31b-it:free',
    'google/gemma-4-31b-it',
    'qwen/qwen3.8-27b:free',
    'qwen/qwen3.8-27b',
  ])('matches the normalized family of %s', modelId => {
    expect(familyHasUnavailableFreeModel(unavailableModelIds, modelId)).toBe(true);
  });

  test.each(['example/region-restricted', 'cohere/north-mini-code'])(
    'does not match %s, which has no unavailable free model',
    modelId => {
      expect(familyHasUnavailableFreeModel(unavailableModelIds, modelId)).toBe(false);
    }
  );
});

describe('readUnavailableModelIds', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('returns an empty list when no config row exists', async () => {
    expect(await readUnavailableModelIds()).toEqual([]);
  });

  test("reads only the stored list, without Auto Small's internal free fallback", async () => {
    await db.insert(ai_gateway_config).values({
      preferred_models: { models: ['provider/b'] },
      unavailable_models: { models: ['provider/c:free'] },
    });
    expect(await readUnavailableModelIds()).toEqual(['provider/c:free']);
  });

  test('throws on an invalid stored list', async () => {
    await db
      .insert(ai_gateway_config)
      .values({ unavailable_models: { models: ['Provider/Model'] } });
    await expect(readUnavailableModelIds()).rejects.toThrow();
  });
});
