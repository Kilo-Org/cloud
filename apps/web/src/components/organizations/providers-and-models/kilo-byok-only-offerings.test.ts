import { describe, expect, it } from '@jest/globals';
import { isKiloByokOnlyOffering } from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';

describe('isKiloByokOnlyOffering', () => {
  it.each([
    ['openai/gpt-5.5', 'amazon-bedrock', true],
    ['openai/gpt-5.5', 'openai', false],
    ['openai/gpt-5.5', 'azure', false],
    ['openai/gpt-oss-120b', 'amazon-bedrock', false],
    ['anthropic/claude-sonnet-4.6', 'amazon-bedrock', false],
  ] as const)('%s at %s is %s', (modelId, providerSlug, expected) => {
    expect(isKiloByokOnlyOffering(modelId, providerSlug)).toBe(expected);
  });
});
