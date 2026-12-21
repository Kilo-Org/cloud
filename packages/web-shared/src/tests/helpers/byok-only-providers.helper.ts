import type { ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';

/**
 * OpenAI models (not gpt-oss) never go to Amazon Bedrock, and Claude goes to Anthropic only for
 * non-trial enterprise organizations.
 */
export const TEST_BYOK_ONLY_PROVIDERS_CONFIG: ByokOnlyProvidersConfig = {
  rules: [
    {
      includes: ['openai', 'gpt'],
      excludes: ['gpt-oss'],
      providers: ['amazon-bedrock'],
      includePaidEnterprise: true,
      note: 'Admin-only reason for the restriction.',
    },
    { includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false },
  ],
};
