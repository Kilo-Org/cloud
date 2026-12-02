import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { LOCAL_FAKE_TRANSCRIPTION_MODEL_IDS } from '@kilocode/app-shared/local-fake-llm';
import type { CustomPricingTiers } from '@kilocode/db/schema-types';
import {
  hasBestEffortGuessDataCollectionRequirement,
  isDeniedByProviderPrivacy,
  isFreeModel,
  isFreeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import {
  customLlmDefinition,
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';

const mockGetCustomPricingConfig = jest.fn(async () => ({ free_models: [] as string[] }));

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  getCustomPricingConfig: () => mockGetCustomPricingConfig(),
}));

const pricing: CustomPricingTiers = [
  {
    start_context_length: 0,
    pricing: {
      prompt_per_million: 2,
      completion_per_million: 8,
      input_cache_read_per_million: null,
      input_cache_write_per_million: null,
    },
  },
];

/**
 * The enablement guard reads the environment on every call, so the cases stub the variables
 * instead of passing an override: a local fake is served only in development, outside Vercel,
 * with a parseable URL.
 */
function stubFakeLlmEnvironment(where: 'local' | 'local-without-url' | 'on-vercel') {
  const stubbed = { ...process.env };
  delete stubbed.VERCEL;
  delete stubbed.FAKE_LLM_URL;
  stubbed.NODE_ENV = 'development';
  if (where !== 'local-without-url') stubbed.FAKE_LLM_URL = 'http://127.0.0.1:11434/v1/';
  if (where === 'on-vercel') stubbed.VERCEL = '1';
  return jest.replaceProperty(process, 'env', stubbed);
}

afterEach(() => {
  jest.restoreAllMocks();
  mockGetCustomPricingConfig.mockReset();
  mockGetCustomPricingConfig.mockImplementation(async () => ({ free_models: [] }));
});

describe('isFreeModel', () => {
  test('judges custom LLM ids by the same rules as other ids', async () => {
    await expect(isFreeModel('acme/custom-model')).resolves.toBe(false);
    await expect(isFreeModel('acme/custom-model-free')).resolves.toBe(true);
    await expect(isFreeModel('stealth/custom-model')).resolves.toBe(true);
  });

  test.each([
    ['openrouter/free', true],
    ['acme/x:free', true],
    ['stealth/model-alpha', true],
    ['anthropic/claude-haiku-4.5', false],
  ])('judges %s -> %s without reading the environment', async (model, expected) => {
    await expect(isFreeModel(model)).resolves.toBe(expected);
  });

  describe('configured free models', () => {
    beforeEach(() => {
      mockGetCustomPricingConfig.mockResolvedValue({
        free_models: ['acme/promo-model'],
      });
    });

    test('treats an exact id listed in free_models as free', async () => {
      await expect(isFreeModel('acme/promo-model')).resolves.toBe(true);
    });

    test('matches a mixed-case id, such as a legacy custom LLM public id, ignoring case', async () => {
      await expect(isFreeModel('Acme/Promo-Model')).resolves.toBe(true);
    });

    test('does not treat an id missing from free_models as free', async () => {
      await expect(isFreeModel('acme/other-model')).resolves.toBe(false);
    });

    test.each([
      'acme/promo-model-2',
      'acme/promo',
      'other/acme/promo-model',
      'acme/promo-model/extra',
      'acme/promo-model ',
      ' acme/promo-model',
    ])('matches whole ids, so %s is not free', async model => {
      await expect(isFreeModel(model)).resolves.toBe(false);
    });

    test('isFreeModelId ignores the configured free models', () => {
      expect(isFreeModelId('acme/promo-model')).toBe(false);
      expect(isFreeModelId('acme/x:free')).toBe(true);
    });

    test('still applies the built-in id rules', async () => {
      await expect(isFreeModel('acme/x:free')).resolves.toBe(true);
    });

    test('makes a listed model count as free for data collection', async () => {
      await expect(hasBestEffortGuessDataCollectionRequirement('acme/promo-model')).resolves.toBe(
        true
      );
      await expect(hasBestEffortGuessDataCollectionRequirement('acme/promo-model-2')).resolves.toBe(
        false
      );
    });

    test('skips the config read for ids the built-in rules already free', async () => {
      await expect(isFreeModel('openrouter/free')).resolves.toBe(true);
      expect(mockGetCustomPricingConfig).not.toHaveBeenCalled();
    });
  });

  test('charges nothing for the local fake models while the fake LLM is enabled', async () => {
    stubFakeLlmEnvironment('local');

    await expect(isFreeModel('fake-deterministic')).resolves.toBe(true);
    await expect(isFreeModel('kilo/fake-deterministic')).resolves.toBe(true);
    for (const model of LOCAL_FAKE_TRANSCRIPTION_MODEL_IDS) {
      await expect(isFreeModel(model)).resolves.toBe(true);
      await expect(isFreeModel(`kilo/${model}`)).resolves.toBe(true);
    }
  });

  test('charges for the local fake ids once the fake LLM is not reachable', async () => {
    stubFakeLlmEnvironment('local-without-url');

    await expect(isFreeModel('fake-deterministic')).resolves.toBe(false);
    for (const model of LOCAL_FAKE_TRANSCRIPTION_MODEL_IDS) {
      await expect(isFreeModel(model)).resolves.toBe(false);
    }
  });

  test('charges for the local fake ids on a deployment, where a fake is never served', async () => {
    stubFakeLlmEnvironment('on-vercel');

    await expect(isFreeModel('fake-deterministic')).resolves.toBe(false);
  });
});

describe('hasBestEffortGuessDataCollectionRequirement', () => {
  beforeAll(async () => {
    await insertCustomLlmForTest('acme/custom-model');
    await insertCustomLlmForTest('acme/priced-custom-model', customLlmDefinition({ pricing }));
    await insertCustomLlmForTest(
      'acme/no-training-model',
      customLlmDefinition({ pricing, may_train_on_prompts: false })
    );
    await insertCustomLlmForTest(
      'acme/training-model',
      customLlmDefinition({ pricing, may_train_on_prompts: true })
    );
  });

  afterAll(async () => {
    await deleteCustomLlmForTest('acme/custom-model');
    await deleteCustomLlmForTest('acme/priced-custom-model');
    await deleteCustomLlmForTest('acme/no-training-model');
    await deleteCustomLlmForTest('acme/training-model');
  });

  test.each([
    ['acme/custom-model', true],
    ['acme/priced-custom-model', true],
    ['acme/training-model', true],
    ['acme/no-training-model', false],
    ['openrouter/free', true],
    ['openai/gpt-4o', false],
    ['fake-deterministic', false],
  ])('%s -> %s', async (model, expected) => {
    stubFakeLlmEnvironment('local-without-url');

    await expect(hasBestEffortGuessDataCollectionRequirement(model)).resolves.toBe(expected);
  });

  test('judges the local fake model by whether the fake LLM is enabled', async () => {
    const enabled = stubFakeLlmEnvironment('local');
    await expect(hasBestEffortGuessDataCollectionRequirement('fake-deterministic')).resolves.toBe(
      true
    );
    enabled.restore();

    stubFakeLlmEnvironment('local-without-url');
    await expect(hasBestEffortGuessDataCollectionRequirement('fake-deterministic')).resolves.toBe(
      false
    );
  });

  test.each([
    ['acme/no-training-model', { zdr: true }, true],
    ['acme/no-training-model', { data_collection: 'deny' as const }, false],
    ['acme/no-training-model', { zdr: false }, false],
    ['acme/no-training-model', undefined, false],
    ['acme/training-model', { data_collection: 'deny' as const }, true],
    ['acme/training-model', { zdr: true }, true],
    ['openrouter/free', { zdr: true }, true],
    ['openrouter/free', { data_collection: 'deny' as const }, true],
    ['openai/gpt-4o', { zdr: true }, false],
    ['openai/gpt-4o', { data_collection: 'deny' as const }, false],
  ])('isDeniedByProviderPrivacy(%s, %j) -> %s', async (model, privacy, expected) => {
    stubFakeLlmEnvironment('local-without-url');

    await expect(isDeniedByProviderPrivacy(model, privacy)).resolves.toBe(expected);
  });
});
