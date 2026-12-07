import { describe, expect, it } from '@jest/globals';
import {
  findPrivateProviderOriginChanges,
  getPrivateProviderBaseUrls,
  getPrivateProviderOrigins,
  isOutsidePrivateProviderOrigins,
  privateProviderOriginChanged,
} from './private-provider-origin';

const STORED = {
  base_url: 'https://bedrock-mantle.us-east-1.api.aws/v1',
  models: [
    {},
    { base_url: 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1' },
    { base_url: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1' },
  ],
};

describe('privateProviderOriginChanged', () => {
  it('compares scheme, host and port only', () => {
    expect(privateProviderOriginChanged('https://a.example/v1', 'https://a.example/v2')).toBe(
      false
    );
    expect(privateProviderOriginChanged('https://a.example/v1', 'https://b.example/v1')).toBe(true);
    expect(privateProviderOriginChanged('https://a.example/v1', 'http://a.example/v1')).toBe(true);
    expect(privateProviderOriginChanged('not a url', 'not a url')).toBe(true);
  });
});

describe('private provider origins', () => {
  it('collects the provider and model base URLs once each', () => {
    expect(getPrivateProviderBaseUrls(STORED)).toEqual([
      'https://bedrock-mantle.us-east-1.api.aws/v1',
      'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1',
      'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
    ]);
    expect([...getPrivateProviderOrigins(STORED)]).toEqual([
      'https://bedrock-mantle.us-east-1.api.aws',
      'https://bedrock-runtime.us-east-1.amazonaws.com',
    ]);
  });

  it('allows any stored host, and only those', () => {
    expect(
      isOutsidePrivateProviderOrigins(STORED, 'https://bedrock-runtime.us-east-1.amazonaws.com/x')
    ).toBe(false);
    expect(isOutsidePrivateProviderOrigins(STORED, 'https://attacker.example/v1')).toBe(true);
    expect(isOutsidePrivateProviderOrigins(STORED, 'not a url')).toBe(true);
  });

  it('names the base URLs of a definition on hosts the saved credentials were not saved for', () => {
    expect(
      findPrivateProviderOriginChanges(STORED, {
        base_url: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
        models: [
          { base_url: 'https://bedrock-mantle.us-east-1.api.aws/openai/v1' },
          { base_url: 'https://bedrock-runtime.us-west-2.amazonaws.com/anthropic/v1' },
          { base_url: null },
        ],
      })
    ).toEqual(['https://bedrock-runtime.us-west-2.amazonaws.com/anthropic/v1']);
  });
});
