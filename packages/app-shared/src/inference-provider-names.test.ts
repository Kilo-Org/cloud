import { describe, expect, it } from 'vitest';

import { inferenceProviderName } from './inference-provider-names';

describe('inferenceProviderName', () => {
  it.each([
    ['bedrock', 'Amazon Bedrock'],
    ['anthropic', 'Anthropic'],
    ['acme-labs', 'Acme Labs'],
    ['private', 'Private'],
    ['unknown', 'Unknown'],
    ['constructor', 'Constructor'],
  ])('names %s %s', (id, name) => {
    expect(inferenceProviderName(id)).toBe(name);
  });
});
