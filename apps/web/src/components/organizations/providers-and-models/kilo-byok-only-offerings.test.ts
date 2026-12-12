import { describe, expect, it } from '@jest/globals';
import { kiloByokOnlyOfferings } from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';

describe('kiloByokOnlyOfferings', () => {
  const rules = [
    { includes: ['openai', 'gpt'], excludes: ['gpt-oss'], providers: ['amazon-bedrock'] },
    { includes: ['claude'], providers: ['anthropic'] },
  ];

  it.each([
    ['openai/gpt-5.5', 'amazon-bedrock', true],
    ['openai/gpt-5.5', 'openai', false],
    ['openai/gpt-5.5', 'azure', false],
    ['openai/gpt-oss-120b', 'amazon-bedrock', false],
    ['anthropic/claude-sonnet-4.6', 'amazon-bedrock', false],
    ['anthropic/claude-sonnet-4.6', 'anthropic', true],
  ] as const)('%s at %s is %s', (modelId, providerSlug, expected) => {
    expect(kiloByokOnlyOfferings(rules)(modelId, providerSlug)).toBe(expected);
  });

  it('tags nothing without rules', () => {
    expect(kiloByokOnlyOfferings([])('anthropic/claude-sonnet-4.6', 'anthropic')).toBe(false);
  });
});
