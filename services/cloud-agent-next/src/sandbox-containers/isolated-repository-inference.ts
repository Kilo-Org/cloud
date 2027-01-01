import { consumeBoundedRequestBodyBytes } from '../bounded-request-body.js';

const MAX_INFERENCE_BODY_BYTES = 4 * 1024 * 1024;
const requestFields = new Set([
  'model',
  'messages',
  'input',
  'instructions',
  'system',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'top_k',
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'stop',
  'stop_sequences',
  'frequency_penalty',
  'presence_penalty',
  'seed',
  'reasoning',
  'reasoning_effort',
  'thinking',
  'response_format',
  'text',
  'metadata',
  'dimensions',
  'encoding_format',
  'include',
  'store',
  'truncation',
  'verbosity',
  'user',
  'cache_control',
  'prompt_cache_key',
  'prompt_cache_retention',
]);

const localContentTypes = new Set([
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
]);

const modelInputFields = new Set([
  'type',
  'role',
  'name',
  'text',
  'thinking',
  'signature',
  'data',
  'image_url',
  'source',
  'detail',
  'id',
  'call_id',
  'arguments',
  'output',
  'input',
  'tool_use_id',
  'is_error',
  'tool_calls',
  'tool_call_id',
  'reasoning',
  'reasoning_details',
  'refusal',
  'status',
  'cache_control',
  'encrypted_content',
  'annotations',
]);
const reasoningDetailTypes = new Set([
  'reasoning.encrypted',
  'reasoning.text',
  'reasoning.summary',
]);

const cacheControlTtlValues = new Set(['5m', '1h']);
const promptCacheRetentionValues = new Set(['24h', 'in_memory']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cacheControl(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === 'ephemeral' &&
    Object.keys(value).every(key => key === 'type' || key === 'ttl') &&
    (value.ttl === undefined ||
      (typeof value.ttl === 'string' && cacheControlTtlValues.has(value.ttl)))
  );
}

function promptCacheKey(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function promptCacheRetention(value: unknown): boolean {
  return typeof value === 'string' && promptCacheRetentionValues.has(value);
}

const imageMediaTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const base64DataPattern = /^[a-zA-Z0-9+/=]+$/;
const base64DataUrlMarker = ';base64,';

function base64Image(value: unknown): boolean {
  if (typeof value !== 'string' || !value.startsWith('data:')) return false;
  const markerIndex = value.indexOf(base64DataUrlMarker);
  if (markerIndex === -1) return false;
  if (!imageMediaTypes.has(value.slice('data:'.length, markerIndex))) return false;
  return base64DataPattern.test(value.slice(markerIndex + base64DataUrlMarker.length));
}

function imageSource(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === 'base64' &&
    Object.keys(value).every(key => key === 'type' || key === 'media_type' || key === 'data') &&
    typeof value.media_type === 'string' &&
    imageMediaTypes.has(value.media_type) &&
    typeof value.data === 'string' &&
    base64DataPattern.test(value.data)
  );
}

function localModelInput(value: unknown, depth = 0): boolean {
  if (depth > 24) return false;
  if (Array.isArray(value)) return value.every(item => localModelInput(item, depth + 1));
  if (!isRecord(value)) return true;
  if (
    value.type !== undefined &&
    (typeof value.type !== 'string' || !localContentTypes.has(value.type))
  )
    return false;
  if ('image_url' in value) {
    const image = value.image_url;
    if (!base64Image(isRecord(image) ? image.url : image)) return false;
    if (isRecord(image) && Object.keys(image).some(key => key !== 'url' && key !== 'detail'))
      return false;
  }
  if (value.type === 'image') {
    if (!imageSource(value.source)) return false;
  } else if ('source' in value) {
    return false;
  }
  return (
    Object.entries(value).every(([key, field]) => {
      if (key === 'content' || key === 'summary') return localModelInput(field, depth + 1);
      if (key === 'reasoning_details')
        return (
          Array.isArray(field) &&
          field.every(
            detail =>
              isRecord(detail) &&
              typeof detail.type === 'string' &&
              reasoningDetailTypes.has(detail.type)
          )
        );
      if (key === 'tool_calls')
        return (
          Array.isArray(field) &&
          field.every(
            call =>
              isRecord(call) &&
              call.type === 'function' &&
              isRecord(call.function) &&
              Object.keys(call).every(key => ['type', 'id', 'index', 'function'].includes(key)) &&
              Object.keys(call.function).every(key => key === 'name' || key === 'arguments')
          )
        );
      return modelInputFields.has(key);
    }) &&
    (value.type !== 'function_call_output' || typeof value.output === 'string')
  );
}

function clientTool(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type !== undefined && value.type !== 'function' && value.type !== 'custom')
    return false;
  if (
    'function' in value &&
    (!isRecord(value.function) ||
      Object.keys(value.function).some(
        key => !['name', 'description', 'parameters', 'strict'].includes(key)
      ))
  )
    return false;
  return Object.keys(value).every(key =>
    [
      'type',
      'name',
      'description',
      'function',
      'input_schema',
      'parameters',
      'strict',
      'cache_control',
    ].includes(key)
  );
}

function clientToolChoice(value: unknown): boolean {
  if (value === undefined || typeof value === 'string') return true;
  if (
    isRecord(value) &&
    typeof value.type === 'string' &&
    ['auto', 'any', 'none', 'tool'].includes(value.type)
  )
    return Object.keys(value).every(key =>
      ['type', 'name', 'disable_parallel_tool_use'].includes(key)
    );
  return clientTool(value);
}

export async function isolatedInferenceBody(request: Request): Promise<string | null> {
  if (
    request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !==
      'application/json' ||
    request.headers.has('Content-Encoding')
  )
    return null;
  const bytes = await consumeBoundedRequestBodyBytes(request, MAX_INFERENCE_BODY_BYTES);
  if (!bytes) return null;
  try {
    const body: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
    );
    if (
      !isRecord(body) ||
      Object.keys(body).some(key => !requestFields.has(key)) ||
      body.model !== ISOLATED_REPOSITORY_MODEL ||
      ![body.messages, body.input, body.system, body.instructions].every(value =>
        localModelInput(value)
      ) ||
      (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(clientTool))) ||
      !clientToolChoice(body.tool_choice) ||
      (body.cache_control !== undefined && !cacheControl(body.cache_control)) ||
      (body.prompt_cache_key !== undefined && !promptCacheKey(body.prompt_cache_key)) ||
      (body.prompt_cache_retention !== undefined &&
        !promptCacheRetention(body.prompt_cache_retention))
    ) {
      return null;
    }
    return JSON.stringify(body);
  } catch {
    return null;
  }
}
import { ISOLATED_REPOSITORY_MODEL } from '../kilo/isolated-repository-gateway.js';
