import { describe, expect, test } from '@jest/globals';
import { isAutoSmallFreeModel } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';

const freeModelId = 'mistralai/mistral-5-nano:free';
const paidModelId = 'mistralai/mistral-5-nano';

describe('isAutoSmallFreeModel', () => {
  test('matches the free model kilo-auto/small routes to', () => {
    expect(AUTO_SMALL_TARGET_MODELS.free).toBe(freeModelId);
    expect(isAutoSmallFreeModel(freeModelId)).toBe(true);
  });

  test.each([paidModelId, 'google/gemma-4-31b-it:free', 'kilo-auto/small', 'openrouter/free'])(
    'does not match %s',
    modelId => {
      expect(isAutoSmallFreeModel(modelId)).toBe(false);
    }
  );
});
