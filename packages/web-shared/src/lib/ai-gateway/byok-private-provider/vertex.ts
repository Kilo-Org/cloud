import type * as z from 'zod';
import { DirectByokModelEndpointSchema, VERTEX_MODEL_ID_PATTERN } from '@kilocode/db/schema-types';
import { appendByokPrivateProviderApiPath } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import { dropThinkingBlocksOnPrefixMismatch } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/thinking-block-binding';
import type { TransformRequestContext } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

/**
 * Vertex AI serves Gemini and the managed open and partner models through its
 * OpenAI-compatible Chat Completions endpoint, Grok's reasoning models through
 * the Responses API on the same base URL, and Claude and Mistral through their
 * own Messages and Chat Completions formats on per-model `rawPredict` URLs.
 */
export const GcpVertexEndpointSchema = DirectByokModelEndpointSchema.extract([
  'openapi',
  'openapi-responses',
  'anthropic',
  'mistral',
]);

export type GcpVertexEndpoint = z.infer<typeof GcpVertexEndpointSchema>;

const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';
// Mistral's API rejects any other request or message field with a 422.
const MISTRAL_REQUEST_FIELDS = new Set([
  'model',
  'messages',
  'temperature',
  'top_p',
  'max_tokens',
  'stream',
  'stream_options',
  'stop',
  'random_seed',
  'response_format',
  'tools',
  'tool_choice',
  'presence_penalty',
  'frequency_penalty',
  'n',
  'parallel_tool_calls',
  'prediction',
  'safe_prompt',
]);
const MISTRAL_MESSAGE_FIELDS = new Set([
  'role',
  'content',
  'name',
  'tool_calls',
  'tool_call_id',
  'prefix',
]);

function deleteFieldsExcept(value: object, allowed: ReadonlySet<string>) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) Reflect.deleteProperty(value, key);
  }
}

/** Reduces an OpenAI-style Chat Completions body to the fields Mistral's API accepts. */
export function toMistralChatCompletionsBody(body: object) {
  const maxCompletionTokens: unknown = Reflect.get(body, 'max_completion_tokens');
  if (Reflect.get(body, 'max_tokens') === undefined && maxCompletionTokens !== undefined) {
    Reflect.set(body, 'max_tokens', maxCompletionTokens);
  }
  const seed: unknown = Reflect.get(body, 'seed');
  if (Reflect.get(body, 'random_seed') === undefined && seed !== undefined) {
    Reflect.set(body, 'random_seed', seed);
  }
  deleteFieldsExcept(body, MISTRAL_REQUEST_FIELDS);

  const messages: unknown = Reflect.get(body, 'messages');
  for (const message of Array.isArray(messages) ? messages : []) {
    if (isRecord(message)) deleteFieldsExcept(message, MISTRAL_MESSAGE_FIELDS);
  }
  const tools: unknown = Reflect.get(body, 'tools');
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (isRecord(tool) && isRecord(tool.function)) delete tool.function.strict;
  }
}

/**
 * The `rawPredict` URL of a Claude (`anthropic`) or Mistral (`mistralai`) model under a Vertex AI
 * `…/locations/<location>` base URL, which puts the model in the path and the streaming mode in
 * the method. The model id must stay one path segment, and the path goes before any query.
 */
export function getGcpVertexRawPredictUrl(
  baseUrl: string,
  publisher: 'anthropic' | 'mistralai',
  modelId: string,
  stream: boolean
) {
  if (!VERTEX_MODEL_ID_PATTERN.test(modelId)) throw new Error('Invalid Vertex AI model id');
  return appendByokPrivateProviderApiPath(
    baseUrl,
    `/publishers/${publisher}/models/${modelId}:${stream ? 'streamRawPredict' : 'rawPredict'}`
  );
}

/** Rewrites an Anthropic Messages request for Vertex AI's `rawPredict`. */
export function toGcpVertexAnthropicRequest(
  context: Pick<TransformRequestContext, 'model' | 'request' | 'extraHeaders'>
) {
  dropThinkingBlocksOnPrefixMismatch(context);
  // rawPredict takes the model from the URL and the API version from the body.
  Reflect.deleteProperty(context.request.body, 'model');
  Reflect.set(context.request.body, 'anthropic_version', VERTEX_ANTHROPIC_VERSION);
}

/** Gemini models are listed without a publisher; the OpenAI-compatible endpoint needs one. */
export function toGcpVertexOpenApiModelId(modelId: string) {
  return modelId.includes('/') ? modelId : `google/${modelId}`;
}
