import * as z from 'zod';
import { ReasoningDetailType } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
import {
  upstreamStreamErrorSchema,
  type UpstreamStreamError,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export const INVALID_ENCRYPTED_CONTENT = 'invalid_encrypted_content';
const BEDROCK_MESSAGE = 'invalid encrypted reasoning';

// Providers add diagnostic fields independently. Check for work before the shared
// error schema strips unknown fields, including inside nested provider metadata.
const outputOrUsageFields = new Set([
  'usage',
  'tool_usage',
  'cost',
  'cost_details',
  'input_tokens',
  'output_tokens',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'output',
  'choices',
  'delta',
  'content',
  'tool_calls',
]);

// OpenRouter stores an upstream error body as a JSON string, including in previous_errors.
function parseRaw(raw: unknown): unknown {
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function noOutputOrUsage(value: unknown): boolean {
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== 'object') continue;
    for (const [key, child] of Object.entries(current)) {
      if (outputOrUsageFields.has(key)) return false;
      if (key === 'raw' && typeof child === 'string') pending.push(parseRaw(child));
      else if (child && typeof child === 'object') pending.push(child);
    }
  }
  return true;
}

const errorFields = upstreamStreamErrorSchema.pick({ code: true, message: true, metadata: true });
const diagnostic = z.unknown().refine(noOutputOrUsage).pipe(errorFields);

function isNativeRejection({ code, message }: UpstreamStreamError): boolean {
  // Bedrock's code alone covers unrelated validation failures.
  return (
    code === INVALID_ENCRYPTED_CONTENT ||
    (code === 'validation_error' && message === BEDROCK_MESSAGE)
  );
}

// Never search untrusted error text for a code: it can echo user input.
function isRawRejection(raw: unknown): boolean {
  const body = parseRaw(raw);
  if (!isRecord(body)) return false;
  const parsed = errorFields.safeParse(body.error);
  return parsed.success && isNativeRejection(parsed.data);
}

function isEncryptedRejection(error: UpstreamStreamError): boolean {
  if (isNativeRejection(error)) return true;
  const { code, message, metadata } = error;
  if ((code !== 400 && code !== '400') || !metadata) return false;
  const codes = [metadata.provider_error_code, metadata.provider_code];
  return (
    codes.includes(INVALID_ENCRYPTED_CONTENT) ||
    (codes.includes('validation_error') &&
      (message === BEDROCK_MESSAGE || isRawRejection(metadata.raw)))
  );
}

// A subsequent endpoint lookup can mask the original 400. Only recover this exact
// HTTP 404 wrapper when every previous attempt was an encrypted-history refusal.
export const maskedEncryptedRejection = z.strictObject({
  user_id: z.string().optional(),
  error: diagnostic.refine(({ code, metadata }) => {
    if (code !== 404 || metadata?.provider_error_code !== '404') return false;
    const previous = metadata.previous_errors;
    return (
      Array.isArray(previous) &&
      previous.length > 0 &&
      previous.every(entry => isRecord(entry) && entry.code === 400 && isRawRejection(entry.raw))
    );
  }),
});

export const encryptedError = diagnostic.refine(isEncryptedRejection).transform(() => ({
  code: INVALID_ENCRYPTED_CONTENT,
  type: undefined,
  resets_in_seconds: undefined,
}));

// A provider rejection can arrive as the only chat chunk inside HTTP 200. Reject
// chunks carrying output, usage, or unknown accounting fields.
export const encryptedReasoningError = z.strictObject({
  id: z.string().optional(),
  object: z.literal('chat.completion.chunk').optional(),
  created: z.number().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  choices: z.tuple([]).optional(),
  user_id: z.string().optional(),
  error: encryptedError,
});

export const standaloneEncryptedError = z.union([
  z.strictObject({ type: z.literal('error').optional(), error: encryptedError }),
  z.strictObject({
    type: z.literal('error'),
    code: z.literal(INVALID_ENCRYPTED_CONTENT),
    message: z.string(),
    param: z.string().nullish(),
  }),
]);

function encryptedItem(item: unknown) {
  return isRecord(item) && item.type === 'reasoning' && typeof item.encrypted_content === 'string';
}

function encryptedDetail(detail: unknown) {
  return (
    isRecord(detail) &&
    detail.type === ReasoningDetailType.Encrypted &&
    typeof detail.data === 'string'
  );
}

function hasEncryptedDetail(message: unknown) {
  return (
    isRecord(message) &&
    message.role === 'assistant' &&
    Array.isArray(message.reasoning_details) &&
    message.reasoning_details.some(encryptedDetail)
  );
}

export function hasEncryptedReasoning(request: GatewayRequest): boolean {
  if (request.kind === 'responses') {
    return Array.isArray(request.body.input) && request.body.input.some(encryptedItem);
  }
  return (
    request.kind === 'chat_completions' &&
    Array.isArray(request.body.messages) &&
    request.body.messages.some(hasEncryptedDetail)
  );
}

/** Remove all encrypted turns together: a rejection often names only the last one. */
export function stripEncryptedReasoning(request: GatewayRequest): number {
  if (request.kind === 'responses' && Array.isArray(request.body.input)) {
    // An item id without its ciphertext may require provider-side state that doesn't exist.
    const input = request.body.input;
    request.body.input = input.filter(item => !encryptedItem(item));
    return input.length - request.body.input.length;
  }
  let removed = 0;
  if (request.kind === 'chat_completions' && Array.isArray(request.body.messages)) {
    for (const message of request.body.messages) {
      if (
        !isRecord(message) ||
        message.role !== 'assistant' ||
        !Array.isArray(message.reasoning_details)
      )
        continue;
      const remaining = message.reasoning_details.filter(detail => !encryptedDetail(detail));
      if (remaining.length === message.reasoning_details.length) continue;
      removed += message.reasoning_details.length - remaining.length;
      if (remaining.length) message.reasoning_details = remaining;
      else delete message.reasoning_details;
    }
  }
  return removed;
}
