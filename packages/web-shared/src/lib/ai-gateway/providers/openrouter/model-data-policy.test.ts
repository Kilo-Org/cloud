import { describe, expect, test } from '@jest/globals';
import {
  modelHasZdr,
  modelHasNoTraining,
  withSnapshotDataPolicy,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';
import { OpenRouterSearchResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

const baseModel = {
  slug: 'anthropic/claude-fable-5',
  name: 'Claude Fable 5',
  author: 'anthropic',
  description: '',
  context_length: 200_000,
  input_modalities: ['text'],
  output_modalities: ['text'],
  group: 'Claude Fable',
  updated_at: '2026-06-09T00:00:00Z',
};

describe('model data policy', () => {
  test.each([undefined, null, {}, { safetyRetention: true }])(
    'does not read a missing endpoint policy as a guarantee: %j',
    data_policy => {
      const response = OpenRouterSearchResponse.parse({
        data: {
          models: [
            {
              ...baseModel,
              endpoint: {
                provider_display_name: 'Test Provider',
                is_free: false,
                pricing: { prompt: '1', completion: '1' },
                data_policy,
              },
            },
          ],
        },
      });
      const model = response.data.models[0];
      if (!model) throw new Error('expected model');

      expect(model.endpoint?.data_policy?.noTraining).toBeUndefined();
      expect(model.endpoint?.data_policy?.zdr).toBeUndefined();
      expect(modelHasNoTraining(model, false)).toBe(false);
      expect(modelHasZdr(model, false)).toBe(false);
      for (const source of ['provider', 'endpoints'] as const) {
        expect(
          withSnapshotDataPolicy(model, { noTraining: false, zdr: false }, source).endpoint
            ?.data_policy
        ).toEqual({ noTraining: false, zdr: false });
      }
    }
  );

  test('preserves resolved safety-only retention despite a retaining provider default', () => {
    const response = OpenRouterSearchResponse.parse({
      data: {
        models: [
          {
            ...baseModel,
            endpoint: {
              provider_display_name: 'SpaceXSI (ZDR)',
              is_free: false,
              pricing: { prompt: '0.000002', completion: '0.000006' },
              data_policy: {
                training: false,
                retainsPrompts: false,
                safetyRetention: true,
              },
            },
          },
        ],
      },
    });

    const model = response.data.models[0];
    if (!model) throw new Error('expected model');
    const normalizedModel = withSnapshotDataPolicy(model, {
      noTraining: false,
      zdr: false,
    });

    expect(normalizedModel.endpoint?.data_policy).toEqual({
      noTraining: true,
      zdr: true,
      safetyRetention: true,
    });
    expect(model.endpoint?.data_policy).toEqual({
      noTraining: true,
      zdr: true,
      safetyRetention: true,
    });
  });

  test.each([
    // [offering training, offering retention, provider no training, no training, ZDR]
    [false, false, false, true, true],
    [false, true, false, false, false],
    [undefined, false, false, false, false],
    [true, false, false, false, false],
    [true, false, true, false, false],
    [undefined, false, true, true, true],
  ])(
    'never reports ZDR without no training: training %s, retention %s, provider no training %s',
    (training, retainsPrompts, providerNoTraining, noTraining, zdr) => {
      const response = OpenRouterSearchResponse.parse({
        data: {
          models: [
            {
              ...baseModel,
              endpoint: {
                provider_display_name: 'Test Provider',
                is_free: false,
                pricing: { prompt: '1', completion: '1' },
                data_policy: { training, retainsPrompts },
              },
            },
          ],
        },
      });
      const model = response.data.models[0];
      if (!model) throw new Error('expected model');

      expect(
        withSnapshotDataPolicy(model, { noTraining: providerNoTraining, zdr: false }).endpoint
          ?.data_policy
      ).toEqual({ noTraining, zdr });
    }
  );

  test('preserves data collection reported by a model route', () => {
    const response = OpenRouterSearchResponse.parse({
      data: {
        models: [
          {
            ...baseModel,
            endpoint: {
              provider_display_name: 'Test Provider',
              is_free: false,
              pricing: { prompt: '0.000002', completion: '0.000006' },
              data_policy: {
                training: true,
                retainsPrompts: true,
              },
            },
          },
        ],
      },
    });

    const model = response.data.models[0];
    if (!model) throw new Error('expected model');
    const normalizedModel = withSnapshotDataPolicy(model, {
      noTraining: true,
      zdr: true,
    });

    expect(normalizedModel.endpoint?.data_policy).toEqual({
      noTraining: false,
      zdr: false,
    });
  });

  test('preserves and uses model endpoint policy overrides', () => {
    const response = OpenRouterSearchResponse.parse({
      data: {
        models: [
          {
            ...baseModel,
            endpoint: {
              provider_display_name: 'Amazon Bedrock (BYOK Only)',
              is_free: false,
              pricing: { prompt: '0.000005', completion: '0.000025' },
              data_policy: {
                training: false,
                retainsPrompts: true,
                retentionDays: 30,
              },
            },
          },
        ],
      },
    });

    const model = response.data.models[0];
    expect(model?.endpoint?.data_policy).toEqual({ noTraining: true, zdr: false });
    expect(model && modelHasNoTraining(model, false)).toBe(true);
    expect(model && modelHasZdr(model, true)).toBe(false);
  });

  test('falls back to the provider policy for snapshots without endpoint policy', () => {
    const response = OpenRouterSearchResponse.parse({
      data: {
        models: [
          {
            ...baseModel,
            endpoint: {
              provider_display_name: 'Amazon Bedrock',
              is_free: false,
              pricing: { prompt: '0.000005', completion: '0.000025' },
            },
          },
        ],
      },
    });

    const model = response.data.models[0];
    expect(model && modelHasNoTraining(model, false)).toBe(false);
    expect(model && modelHasZdr(model, false)).toBe(false);
  });
});
