import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import { z } from 'zod';
import { reasoningDetailSchema } from '../custom-llm/reasoning-details';
import type { LlmProxyPath } from './llm-proxy-request';

export const ISOLATED_INFERENCE_MODEL = 'anthropic/claude-sonnet-4.6';
export const ISOLATED_INFERENCE_PROVIDER = 'amazon-bedrock';

export function parseIsolatedInferencePath(url: URL): LlmProxyPath | null {
  if (url.search !== '') return null;
  switch (url.pathname) {
    case '/api/v1/isolated/chat/completions':
      return { kind: 'chat_completions' };
    case '/api/v1/isolated/messages':
      return { kind: 'messages' };
    case '/api/v1/isolated/responses':
      return { kind: 'responses' };
    default:
      return null;
  }
}

const record = z.record(z.string(), z.unknown());
const cacheControl = z.strictObject({
  type: z.literal('ephemeral'),
  ttl: z.enum(['5m', '1h']).optional(),
});
const functionDefinition = z.strictObject({
  name: z.string(),
  description: z.string().optional(),
  parameters: record.optional(),
  strict: z.boolean().nullish(),
});
const clientTool = z.union([
  z.strictObject({
    type: z.literal('function'),
    function: functionDefinition,
    cache_control: cacheControl.optional(),
  }),
  functionDefinition.extend({ type: z.literal('function') }),
  z.strictObject({
    type: z.literal('custom').optional(),
    name: z.string(),
    description: z.string().optional(),
    input_schema: record,
    strict: z.boolean().optional(),
    cache_control: cacheControl.optional(),
  }),
]);
const clientToolChoice = z.union([
  z.enum(['auto', 'none', 'required']),
  z.strictObject({
    type: z.enum(['auto', 'none', 'any']),
    disable_parallel_tool_use: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('tool'),
    name: z.string(),
    disable_parallel_tool_use: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('function'), name: z.string() }),
  z.strictObject({ type: z.literal('function'), function: z.strictObject({ name: z.string() }) }),
]);
const textFormat = z.strictObject({ type: z.enum(['text', 'json_object']) });
const jsonSchemaFormat = z.strictObject({
  name: z.string(),
  description: z.string().optional(),
  schema: record,
  strict: z.boolean().nullish(),
});

const inlineImage = z.string().regex(/^data:image\/(?:jpeg|png|gif|webp);base64,[A-Za-z0-9+/=]+$/);
const encodedImage = z.strictObject({
  type: z.literal('base64'),
  media_type: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
  data: z.string().regex(/^[A-Za-z0-9+/=]+$/),
});

type LocalInput = string | null | LocalInput[] | Record<string, unknown>;
const localInput: z.ZodType<LocalInput> = z.lazy(() =>
  z.union([
    z.string(),
    z.null(),
    z.array(localInput),
    z
      .strictObject({
        type: z
          .enum([
            'text',
            'input_text',
            'output_text',
            'reasoning',
            'thinking',
            'redacted_thinking',
            'image',
            'image_url',
            'input_image',
            'function_call',
            'function_call_output',
            'tool_use',
            'tool_result',
            'message',
            'refusal',
            'summary_text',
          ])
          .optional(),
        role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']).optional(),
        name: z.string().optional(),
        content: localInput.optional(),
        summary: localInput.optional(),
        text: z.string().optional(),
        thinking: z.string().optional(),
        signature: z.string().optional(),
        data: z.string().optional(),
        image_url: z
          .union([
            inlineImage,
            z.strictObject({
              url: inlineImage,
              detail: z.enum(['auto', 'low', 'high']).optional(),
            }),
          ])
          .optional(),
        source: encodedImage.optional(),
        detail: z.enum(['auto', 'low', 'high']).optional(),
        id: z.string().nullish(),
        call_id: z.string().optional(),
        arguments: z.string().optional(),
        output: z.string().optional(),
        input: record.optional(),
        tool_use_id: z.string().optional(),
        is_error: z.boolean().optional(),
        tool_calls: z
          .array(
            z.strictObject({
              id: z.string().optional(),
              type: z.literal('function'),
              index: z.number().optional(),
              function: z.strictObject({ name: z.string(), arguments: z.string() }),
            })
          )
          .optional(),
        tool_call_id: z.string().optional(),
        reasoning: z.string().nullish(),
        reasoning_details: z.array(reasoningDetailSchema).optional(),
        refusal: z.string().nullish(),
        status: z.enum(['in_progress', 'completed', 'incomplete']).optional(),
        cache_control: cacheControl.optional(),
        encrypted_content: z.string().nullish(),
        annotations: z.tuple([]).optional(),
      })
      .refine(
        value =>
          (value.type !== 'image' || value.source !== undefined) &&
          ((value.type !== 'image_url' && value.type !== 'input_image') ||
            value.image_url !== undefined)
      ),
  ])
);

const isolatedBody = z.strictObject({
  model: z.literal(ISOLATED_INFERENCE_MODEL),
  instructions: z.string().optional(),
  system: localInput.optional(),
  tools: z.array(clientTool).optional(),
  tool_choice: clientToolChoice.optional(),
  parallel_tool_calls: z.boolean().optional(),
  stream: z.boolean().optional(),
  stream_options: z.strictObject({ include_usage: z.boolean().optional() }).optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  top_k: z.number().optional(),
  max_tokens: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  max_output_tokens: z.number().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  stop_sequences: z.array(z.string()).optional(),
  frequency_penalty: z.number().optional(),
  presence_penalty: z.number().optional(),
  seed: z.number().optional(),
  reasoning: z
    .strictObject({
      effort: z.string().optional(),
      summary: z.string().nullish(),
      max_tokens: z.number().optional(),
      exclude: z.boolean().optional(),
      enabled: z.boolean().optional(),
    })
    .optional(),
  reasoning_effort: z.string().optional(),
  thinking: z
    .strictObject({
      type: z.enum(['enabled', 'disabled', 'adaptive']),
      budget_tokens: z.number().optional(),
    })
    .optional(),
  response_format: z
    .union([
      textFormat,
      z.strictObject({ type: z.literal('json_schema'), json_schema: jsonSchemaFormat }),
    ])
    .optional(),
  text: z
    .strictObject({
      format: z
        .union([textFormat, jsonSchemaFormat.extend({ type: z.literal('json_schema') })])
        .optional(),
      verbosity: z.enum(['low', 'medium', 'high']).optional(),
    })
    .optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  include: z.array(z.literal('reasoning.encrypted_content')).optional(),
  store: z.literal(false).optional(),
  truncation: z.enum(['auto', 'disabled']).optional(),
  verbosity: z.enum(['low', 'medium', 'high']).optional(),
  user: z.string().optional(),
  cache_control: cacheControl.optional(),
  prompt_cache_key: z.string().min(1).max(64).optional(),
  prompt_cache_retention: z.enum(['in_memory', '24h']).optional(),
  // Keep the turn-varying conversation payload last so the serialized system/tool prefix
  // stays byte-identical across turns.
  input: z.union([z.string(), z.array(localInput)]).optional(),
  messages: z.array(localInput).optional(),
});

function hasOnlyLocalReferences(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (Array.isArray(value)) return value.every(item => hasOnlyLocalReferences(item, depth + 1));
  if (value === null || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, child]) => {
    // Tool JSON Schemas can reference definitions within themselves, never an external resource.
    if (key === '$ref' || key === '$dynamicRef' || key === '$recursiveRef') {
      return typeof child === 'string' && child.startsWith('#');
    }
    if (key === '$schema') {
      return (
        child === 'http://json-schema.org/draft-07/schema#' ||
        child === 'https://json-schema.org/draft/2020-12/schema'
      );
    }
    if (['$id', '$dynamicAnchor', 'extends', '__proto__'].includes(key)) return false;
    return hasOnlyLocalReferences(child, depth + 1);
  });
}

export async function readIsolatedInferenceBody(request: Request) {
  if (
    request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !==
      'application/json' ||
    request.headers.has('content-encoding') ||
    request.body === null
  )
    return null;
  const result = await readBoundedBody(request.body, 4 * 1024 * 1024, {
    signal: request.signal,
    deadlineMs: 10_000,
  });
  if (!result.ok) return null;
  try {
    const body: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(result.bytes)
    );
    if (!hasOnlyLocalReferences(body)) return null;
    const parsed = isolatedBody.safeParse(body);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
