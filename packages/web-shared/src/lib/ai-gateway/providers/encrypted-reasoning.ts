import * as z from 'zod';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export const INVALID_ENCRYPTED_CONTENT = 'invalid_encrypted_content';
const invalidCode = z.literal(INVALID_ENCRYPTED_CONTENT);
// Bedrock's code alone covers unrelated validation failures. Require its exact diagnostic.
const bedrockMessage = z.literal('invalid encrypted reasoning');
const nativeError = z.strictObject({
  code: invalidCode,
  type: z.literal('invalid_request_error').optional(),
  message: z.string(),
  param: z.string().nullish(),
});
const nativeRejection = z.union([
  nativeError,
  nativeError.extend({ code: z.literal('validation_error'), message: bedrockMessage }),
]);

// OpenRouter's raw field is a JSON string. Never search upstream text for a code: it can
// echo user input. The outer error and a previous attempt both use this shape.
function isRawRejection(raw: string): boolean {
  try {
    const body: unknown = JSON.parse(raw);
    return isRecord(body) && nativeRejection.safeParse(body.error).success;
  } catch {
    return false;
  }
}

const previousError = z.strictObject({
  code: z.number(),
  provider_name: z.string(),
  message: z.string(),
  raw: z.string().optional(),
});
const previousRejection = previousError.extend({
  code: z.literal(400),
  raw: z.string().refine(isRawRejection),
});
const routerMetadata = z.strictObject({
  provider_name: z.string().nullish(),
  error_type: z.literal('invalid_request').optional(),
  is_byok: z.boolean().optional(),
  raw: z.string().optional(),
  previous_errors: z.array(previousError).optional(),
});
const routerRejection = z
  .strictObject({
    code: z.literal([400, '400']),
    message: z.string(),
    metadata: routerMetadata.extend({
      provider_code: z.union([invalidCode, z.literal('validation_error')]).optional(),
      provider_error_code: z.union([invalidCode, z.literal('validation_error')]).optional(),
    }),
  })
  .refine(({ message, metadata }) => {
    const codes = [metadata.provider_error_code, metadata.provider_code];
    if (codes.includes(INVALID_ENCRYPTED_CONTENT)) return true;
    return (
      codes.includes('validation_error') &&
      (bedrockMessage.safeParse(message).success || (metadata.raw && isRawRejection(metadata.raw)))
    );
  });

// A subsequent endpoint lookup can mask the original 400. Only recover this exact
// HTTP 404 wrapper when every previous attempt was an encrypted-history refusal.
export const maskedEncryptedRejection = z.strictObject({
  user_id: z.string().optional(),
  error: z.strictObject({
    code: z.literal(404),
    message: z.string(),
    metadata: routerMetadata.extend({
      provider_error_code: z.literal('404'),
      previous_errors: z.array(previousRejection).min(1),
    }),
  }),
});

export const encryptedError = z.union([nativeRejection, routerRejection]).transform(() => ({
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
  nativeError.extend({ type: z.literal('error') }),
]);

function encryptedItem(item: unknown) {
  return isRecord(item) && item.type === 'reasoning' && typeof item.encrypted_content === 'string';
}

function encryptedDetail(detail: unknown) {
  return (
    isRecord(detail) && detail.type === 'reasoning.encrypted' && typeof detail.data === 'string'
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
