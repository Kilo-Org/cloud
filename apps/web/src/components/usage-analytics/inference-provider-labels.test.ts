import {
  CANONICAL_INFERENCE_PROVIDER_IDS,
  canonicalInferenceProviderId,
} from '@/lib/public-inference-provider';
import { formatRequestLogProvider } from '@/lib/request-logs/provider-label';
import { inferenceProviderDisplayLabel } from './inference-provider-labels';

describe('inferenceProviderDisplayLabel', () => {
  test.each([
    'bedrock',
    'amazon-bedrock',
    'google-ai-studio',
    'martian',
    'custom',
    'Acme_Labs',
    'anthropic',
  ])('labels %s as request logs do', provider => {
    expect(inferenceProviderDisplayLabel(canonicalInferenceProviderId(provider))).toBe(
      formatRequestLogProvider(provider)
    );
  });

  test('names private providers and usage without a provider', () => {
    const names = new Map([['private-a1b2c3d4e5', 'Internal gateway']]);
    expect(inferenceProviderDisplayLabel('private-a1b2c3d4e5', names)).toBe('Internal gateway');
    expect(inferenceProviderDisplayLabel('unknown')).toBe('Unknown');
  });

  test('canonical ids are stable and have distinct labels', () => {
    const ids = [...new Set(Object.values(CANONICAL_INFERENCE_PROVIDER_IDS))];
    expect(ids.map(canonicalInferenceProviderId)).toEqual(ids);
    expect(new Set(ids.map(id => inferenceProviderDisplayLabel(id))).size).toBe(ids.length);
  });
});
