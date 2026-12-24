import {
  CANONICAL_INFERENCE_PROVIDER_IDS,
  canonicalInferenceProviderId,
} from '@/lib/public-inference-provider';
import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';
import { formatRequestLogProvider } from '@/lib/request-logs/provider-label';

describe('canonicalInferenceProviderId', () => {
  test.each([
    'bedrock',
    'amazon-bedrock',
    'google-ai-studio',
    'martian',
    'custom',
    'Acme_Labs',
    'anthropic',
  ])('labels %s as request logs do', provider => {
    expect(inferenceProviderName(canonicalInferenceProviderId(provider))).toBe(
      formatRequestLogProvider(provider)
    );
  });

  test('labels private providers and usage without a provider', () => {
    const privateId = canonicalInferenceProviderId('private-a1b2c3d4e5');
    expect(inferenceProviderName(privateId)).toBe('Private');
    expect(inferenceProviderName('unknown')).toBe('Unknown');
  });

  test('canonical ids are stable and have distinct labels', () => {
    const ids = [...new Set(Object.values(CANONICAL_INFERENCE_PROVIDER_IDS))];
    expect(ids.map(canonicalInferenceProviderId)).toEqual(ids);
    expect(new Set(ids.map(id => inferenceProviderName(id))).size).toBe(ids.length);
  });
});
