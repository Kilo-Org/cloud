import type * as z from 'zod';
import { DirectByokModelEndpointSchema } from '@kilocode/db/schema-types';
import { isKimiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/moonshotai';
import {
  ReasoningDetailsTransform,
  type GatewayChatApiKind,
  type ProviderResponseTransforms,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';

/**
 * Bedrock serves its catalog from two hosts:
 * - `bedrock-mantle` speaks Chat Completions for most open-weight models
 *   (`/v1`), returning their reasoning as a `reasoning` string, and the
 *   Responses API for OpenAI's GPT models and Gemma (`/openai/v1`).
 * - `bedrock-runtime` speaks Anthropic Messages for Claude, and Chat
 *   Completions and the Responses API for models only available through a
 *   cross-region inference profile.
 */
export const AwsBedrockEndpointSchema = DirectByokModelEndpointSchema.extract([
  'mantle-chat',
  'mantle-openai',
  'runtime-anthropic',
  'runtime-openai',
  'runtime-responses',
]);

export type AwsBedrockEndpoint = z.infer<typeof AwsBedrockEndpointSchema>;

export const AWS_BEDROCK_ENDPOINTS = {
  'mantle-chat': {
    api: 'chat_completions',
    url: region => `https://bedrock-mantle.${region}.api.aws/v1`,
  },
  'mantle-openai': {
    api: 'responses',
    url: region => `https://bedrock-mantle.${region}.api.aws/openai/v1`,
  },
  'runtime-anthropic': {
    api: 'messages',
    url: region => `https://bedrock-runtime.${region}.amazonaws.com/anthropic/v1`,
  },
  'runtime-openai': {
    api: 'chat_completions',
    url: region => `https://bedrock-runtime.${region}.amazonaws.com/openai/v1`,
  },
  'runtime-responses': {
    api: 'responses',
    url: region => `https://bedrock-runtime.${region}.amazonaws.com/openai/v1`,
  },
} as const satisfies Record<
  AwsBedrockEndpoint,
  { api: GatewayChatApiKind; url(region: string): string }
>;

/**
 * Where Chat Completions return reasoning, verified on 2026-10-26: mantle
 * returns a `reasoning` string, and so does runtime except for Moonshot's Kimi,
 * which returns `reasoning_content`.
 */
export function getAwsBedrockResponseTransforms(
  endpoint: AwsBedrockEndpoint,
  modelId: string
): ProviderResponseTransforms | null {
  if (AWS_BEDROCK_ENDPOINTS[endpoint].api !== 'chat_completions') return null;
  if (endpoint === 'runtime-openai' && isKimiModel(modelId)) {
    return ReasoningDetailsTransform.ReasoningContent;
  }
  return ReasoningDetailsTransform.Reasoning;
}
