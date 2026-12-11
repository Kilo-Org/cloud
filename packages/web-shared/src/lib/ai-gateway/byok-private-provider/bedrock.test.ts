import { describe, expect, it } from '@jest/globals';
import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { AWS_BEDROCK_ENDPOINTS, getAwsBedrockResponseTransforms } from './bedrock';

describe('AWS_BEDROCK_ENDPOINTS', () => {
  it.each([
    {
      endpoint: 'mantle-chat',
      id: 'zai.glm-5',
      apiUrl: 'https://bedrock-mantle.eu-west-1.api.aws/v1',
      api: 'chat_completions',
      responseTransforms: ReasoningDetailsTransform.Reasoning,
    },
    {
      endpoint: 'mantle-openai',
      id: 'openai.gpt-5.5',
      apiUrl: 'https://bedrock-mantle.eu-west-1.api.aws/openai/v1',
      api: 'responses',
      responseTransforms: null,
    },
    {
      endpoint: 'runtime-anthropic',
      id: 'global.anthropic.claude-sonnet-4-6',
      apiUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1',
      api: 'messages',
      responseTransforms: null,
    },
    {
      endpoint: 'runtime-openai',
      id: 'global.zai.glm-5.3',
      apiUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
      api: 'chat_completions',
      responseTransforms: ReasoningDetailsTransform.Reasoning,
    },
    {
      endpoint: 'runtime-openai',
      id: 'global.moonshotai.kimi-k3',
      apiUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
      api: 'chat_completions',
      responseTransforms: ReasoningDetailsTransform.ReasoningContent,
    },
    {
      endpoint: 'runtime-responses',
      id: 'global.xai.grok-4.7',
      apiUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
      api: 'responses',
      responseTransforms: null,
    },
  ] as const)(
    'serves $id on $endpoint from $apiUrl over $api',
    ({ endpoint, id, apiUrl, api, responseTransforms }) => {
      expect(AWS_BEDROCK_ENDPOINTS[endpoint].url('eu-west-1')).toBe(apiUrl);
      expect(AWS_BEDROCK_ENDPOINTS[endpoint].api).toBe(api);
      expect(getAwsBedrockResponseTransforms(endpoint, id)).toBe(responseTransforms);
    }
  );
});
