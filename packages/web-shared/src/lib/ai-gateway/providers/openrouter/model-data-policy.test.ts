import { describe, expect, test } from '@jest/globals';
import {
  modelRetainsPrompts,
  modelTrains,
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
      training: true,
      retainsPrompts: true,
    });

    expect(normalizedModel.endpoint?.data_policy).toEqual({
      training: true,
      retainsPrompts: false,
      safetyRetention: true,
    });
    expect(model.endpoint?.data_policy).toEqual({
      training: false,
      retainsPrompts: false,
      safetyRetention: true,
    });
  });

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
      training: false,
      retainsPrompts: false,
    });

    expect(normalizedModel.endpoint?.data_policy).toEqual({
      training: true,
      retainsPrompts: true,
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
    expect(model?.endpoint?.data_policy).toEqual({ training: false, retainsPrompts: true });
    expect(model && modelTrains(model, true)).toBe(false);
    expect(model && modelRetainsPrompts(model, false)).toBe(true);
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
    expect(model && modelTrains(model, true)).toBe(true);
    expect(model && modelRetainsPrompts(model, true)).toBe(true);
  });
});
