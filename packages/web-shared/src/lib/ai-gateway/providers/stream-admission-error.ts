import * as z from 'zod';
import { readBoundedErrorBody } from '@kilocode/web-shared/lib/ai-gateway/bounded-error-body';
import {
  encryptedError,
  encryptedReasoningError,
  INVALID_ENCRYPTED_CONTENT,
  maskedEncryptedRejection,
  standaloneEncryptedError,
} from '@kilocode/web-shared/lib/ai-gateway/providers/encrypted-reasoning';
import { CLAUDE_BILLING_REFUSALS } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/refusal';
import { ChatGptSharingLimitCodeSchema } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  UPSTREAM_ERROR_CODES,
  UPSTREAM_MESSAGES_ACCOUNT_ERROR_TYPES,
  UPSTREAM_MESSAGES_AUTH_ERROR_TYPES,
  UPSTREAM_MESSAGES_SPEND_LIMIT_CODES,
  UPSTREAM_OPENAI_ADMISSION_CODES,
  UPSTREAM_ROUTER_ADMISSION_CODES,
} from '@kilocode/web-shared/lib/ai-gateway/upstream-error-codes';

// Responses snapshots can repeat the entire tool catalogue. Bound both the queued bytes on
// the original response and the wait before handing a normal stream to the caller.
const MAX_PROBE_BYTES = 128 * 1024;
const MAX_PROBE_CHUNKS = 512;
const DEFAULT_PROBE_MS = 250;
// Subscription limits can arrive after empty progress events. Output still ends the probe immediately.
const SUBSCRIPTION_FAILOVER_PROBE_MS = 2_000;
// OpenRouter can send several seconds of processing comments before rejecting the history.
const ENCRYPTED_REASONING_PROBE_MS = 20_000;

function onlyZeroCounters(value: unknown): boolean {
  return value === 0 || (isRecord(value) && Object.values(value).every(onlyZeroCounters));
}

// Only explicit admission failures. A generic server error, timeout or disconnect can
// follow billable work even when no usage made it onto the wire.
const admissionCode = z.enum([
  ...UPSTREAM_OPENAI_ADMISSION_CODES,
  ...ChatGptSharingLimitCodeSchema.options,
]);

const openAiError = z
  .strictObject({
    code: admissionCode.nullish(),
    type: z
      .union([admissionCode, z.enum(['tokens', 'requests', 'invalid_request_error'])])
      .optional(),
    message: z.string(),
    param: z.literal('model').nullish(),
    headers: z.record(z.string(), z.string()).optional(),
    resets_in_seconds: z.number().finite().nonnegative().optional(),
  })
  .refine(({ code, type, param }) => {
    if (param === 'model' && code !== UPSTREAM_ERROR_CODES.modelNotFound) return false;
    if (type === 'tokens' || type === 'requests')
      return code === UPSTREAM_ERROR_CODES.rateLimitExceeded;
    // OpenAI also wraps ChatGPT subscription limits in this generic client-error type.
    if (type === 'invalid_request_error')
      return (
        code === UPSTREAM_ERROR_CODES.invalidApiKey ||
        code === UPSTREAM_ERROR_CODES.modelNotFound ||
        ChatGptSharingLimitCodeSchema.safeParse(code).success
      );
    return code
      ? !type ||
          type === code ||
          (type === UPSTREAM_ERROR_CODES.authenticationError &&
            code === UPSTREAM_ERROR_CODES.invalidApiKey)
      : !!type;
  })
  .transform(({ code, type, resets_in_seconds }) => {
    const marker = code ?? type;
    if (!marker) return z.NEVER;
    return { code: marker, type, resets_in_seconds };
  });

// OpenRouter also sends HTTP-style codes inside a standalone SSE error envelope.
const routerError = z.strictObject({
  code: z.literal(UPSTREAM_ROUTER_ADMISSION_CODES),
  message: z.string(),
  metadata: z.strictObject({ provider_name: z.string().nullable().optional() }).optional(),
});
const chatError = z.strictObject({
  error: z.union([openAiError, routerError]),
  user_id: z.string().optional(),
});

const limitDetails = z.strictObject({
  error_code: z.enum([
    CLAUDE_BILLING_REFUSALS.spendingLimit,
    CLAUDE_BILLING_REFUSALS.billingUnavailable,
    ...UPSTREAM_MESSAGES_SPEND_LIMIT_CODES,
  ]),
});
const messagesError = z.strictObject({
  type: z.literal('error'),
  error: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.enum(UPSTREAM_MESSAGES_AUTH_ERROR_TYPES),
      message: z.string(),
    }),
    z.strictObject({
      type: z.enum(UPSTREAM_MESSAGES_ACCOUNT_ERROR_TYPES),
      message: z.string(),
      details: limitDetails.optional(),
    }),
  ]),
  request_id: z.string().nullish(),
});

// Allow echoed request configuration, but don't silently strip new response fields which
// could carry generated content or additional accounting outside `output` and `usage`.
const emptyResponse = z.strictObject({
  id: z.string().min(1),
  object: z.literal('response'),
  background: z.literal(false),
  output: z.tuple([]),
  // Vercel supplies a zeroed usage snapshot where OpenRouter sends null. Require
  // all totals and check nested counters too, including cache and reasoning.
  usage: z
    .strictObject({
      input_tokens: z.literal(0),
      output_tokens: z.literal(0),
      total_tokens: z.literal(0),
      input_tokens_details: z.record(z.string(), z.literal(0)).optional(),
      output_tokens_details: z.record(z.string(), z.literal(0)).optional(),
    })
    .nullable(),
  tool_usage: z.custom(onlyZeroCounters).optional(),
  incomplete_details: z.null(),
  completed_at: z.null().optional(),
  input_transformations: z.tuple([]).optional(),
  created_at: z.number().optional(),
  model: z.string().optional(),
  instructions: z.unknown().optional(),
  tools: z.unknown().optional(),
  tool_choice: z.unknown().optional(),
  parallel_tool_calls: z.unknown().optional(),
  max_tool_calls: z.unknown().optional(),
  max_output_tokens: z.unknown().optional(),
  reasoning: z.unknown().optional(),
  text: z.unknown().optional(),
  image: z.unknown().optional(),
  frequency_penalty: z.unknown().optional(),
  presence_penalty: z.unknown().optional(),
  temperature: z.unknown().optional(),
  top_p: z.unknown().optional(),
  top_logprobs: z.unknown().optional(),
  prompt_cache_key: z.unknown().optional(),
  prompt_cache_retention: z.unknown().optional(),
  truncation: z.unknown().optional(),
  previous_response_id: z.unknown().optional(),
  service_tier: z.unknown().optional(),
  safety_identifier: z.unknown().optional(),
  user: z.unknown().optional(),
  store: z.unknown().optional(),
  metadata: z.unknown().optional(),
  moderation: z.unknown().optional(),
  access_programs: z.unknown().optional(),
});

const progress = emptyResponse.extend({ status: z.literal('in_progress'), error: z.null() });
const progressEvent = z.strictObject({
  type: z.enum(['response.created', 'response.in_progress']),
  sequence_number: z.number(),
  response: progress,
});
const responseRefusal = z.union([openAiError, encryptedError]);
const responseError = z.union([
  z.strictObject({ type: z.literal('error'), sequence_number: z.number(), error: responseRefusal }),
  // The native Responses API puts the code directly on the event.
  z
    .strictObject({
      type: z.literal('error'),
      sequence_number: z.number(),
      code: z.union([admissionCode, z.literal(INVALID_ENCRYPTED_CONTENT)]),
      message: z.string(),
      param: z.string().nullish(),
    })
    .refine(event => event.param == null || event.code === INVALID_ENCRYPTED_CONTENT),
]);
const failedEvent = z.strictObject({
  type: z.literal('response.failed'),
  sequence_number: z.number(),
  response: emptyResponse.extend({ status: z.literal('failed'), error: responseRefusal }),
});

export type StreamAdmissionError = { code: string; resets_in_seconds?: number };

/** A null result means empty progress; undefined permanently disqualifies this stream. */
function responsesMatcher() {
  let id: string | undefined;
  let refusal: (StreamAdmissionError & { type?: string }) | undefined;
  let failed = false;
  return (
    index: number,
    name: string | undefined,
    payload: unknown
  ): StreamAdmissionError | null | undefined => {
    if (failed) return undefined;
    // Gateways can omit the SSE event field. An explicit field must still agree with the payload.
    if (name === undefined && isRecord(payload) && typeof payload.type === 'string')
      name = payload.type;
    if (name === 'error' && (index === 0 || index === 2)) {
      const event = responseError.parse(payload);
      if (event.sequence_number !== index) return undefined;
      refusal = 'error' in event ? event.error : { code: event.code };
      return refusal;
    }
    if (index < 2) {
      if (refusal || name !== (index === 0 ? 'response.created' : 'response.in_progress'))
        return undefined;
      const event = progressEvent.parse(payload);
      id ??= event.response.id;
      if (event.sequence_number !== index || event.response.id !== id || event.type !== name)
        return undefined;
      return null;
    }
    if (name !== 'response.failed') return undefined;
    const event = failedEvent.parse(payload);
    const { error } = event.response;
    if (event.sequence_number !== index || event.response.id !== id) return undefined;
    if (
      refusal &&
      (refusal.code !== error.code || (refusal.type && error.type && refusal.type !== error.type))
    )
      return undefined;
    failed = true;
    return {
      code: error.code,
      resets_in_seconds: error.resets_in_seconds ?? refusal?.resets_in_seconds,
    };
  };
}

/**
 * Match the wire protocol, not the credential or gateway. Messages and Chat Completions must
 * contain only an admission error (even message_start can report input usage). Responses can
 * also send empty lifecycle snapshots. Require clean EOF: a trailing failed snapshot can still
 * report usage. Reject anything outside these sequences, including partial SSE frames.
 */
export async function readAdmissionError(
  request: GatewayRequest,
  response: Response,
  {
    signal,
    encryptedReasoning,
    subscriptionFailover,
  }: {
    signal?: AbortSignal;
    encryptedReasoning?: 'retry' | 'notice';
    subscriptionFailover: boolean;
  }
): Promise<StreamAdmissionError | undefined> {
  if (
    encryptedReasoning === 'retry' &&
    (response.status === 400 || response.status === 404) &&
    !signal?.aborted
  ) {
    if (response.bodyUsed || response.body?.locked) return undefined;
    const body = await readBoundedErrorBody(response.clone());
    if (response.status === 404)
      return maskedEncryptedRejection.safeParse(body).success
        ? { code: INVALID_ENCRYPTED_CONTENT }
        : undefined;
    return encryptedReasoningError.safeParse(body).data?.error;
  }
  if (
    request.kind === 'generate_content' ||
    request.body.stream !== true ||
    response.status !== 200 ||
    !response.body ||
    signal?.aborted ||
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream'
  )
    return undefined;

  // Probe a tee so a timeout, read error, or unavailable next route preserves the original bytes.
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = response.clone().body?.getReader();
  } catch {
    // A locked or disturbed body cannot be inspected safely.
    return undefined;
  }
  if (!reader) return undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    // Cancelling a tee branch can wait for the other branch to finish.
    void reader.cancel().catch(() => {});
  };
  let timer = setTimeout(
    stop,
    subscriptionFailover ? SUBSCRIPTION_FAILOVER_PROBE_MS : DEFAULT_PROBE_MS
  );
  let extended = false;
  signal?.addEventListener('abort', stop);
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let pending = '';
    let index = 0;
    let refusal: StreamAdmissionError | null | undefined;
    let doneMarker = false;
    const matchResponses = responsesMatcher();
    for (let chunk = 0; !stopped && chunk < MAX_PROBE_CHUNKS; chunk++) {
      const { done, value } = await reader.read();
      if (done) {
        if (stopped || pending || decoder.decode()) return undefined;
        if (refusal?.code === INVALID_ENCRYPTED_CONTENT && !encryptedReasoning) return undefined;
        return refusal ?? undefined;
      }
      size += value.byteLength;
      if (size > MAX_PROBE_BYTES) return undefined;
      const frames = (pending + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
      pending = frames.pop() ?? '';
      for (const frame of frames) {
        if (doneMarker) return undefined;
        // A keep-alive can precede the refusal. Never skip a frame that also has data lines.
        if (
          frame.startsWith(':') &&
          frame.split(/\r\n|\r|\n/).every(line => line.startsWith(':'))
        ) {
          // Don't hold back normal lifecycle events or slow streams for the longer window.
          if (encryptedReasoning === 'retry' && !extended && frame === ': OPENROUTER PROCESSING') {
            extended = true;
            clearTimeout(timer);
            timer = setTimeout(stop, ENCRYPTED_REASONING_PROBE_MS);
          }
          continue;
        }
        const match = /^(?:event: ([\w.]+)\r?\n)?data: ([^\r\n]+)$/.exec(frame);
        if (!match) return undefined;
        if (refusal && !match[1] && match[2] === '[DONE]' && request.kind !== 'messages') {
          doneMarker = true;
          continue;
        }
        // Only a sequenced Responses refusal can still have a matching failed snapshot.
        if (refusal && index === 0) return undefined;
        const payload: unknown = JSON.parse(match[2]);
        if (
          encryptedReasoning &&
          index === 0 &&
          (!match[1] || match[1] === 'error') &&
          isRecord(payload) &&
          (payload.error || payload.type === 'error') &&
          standaloneEncryptedError.safeParse(payload).success
        ) {
          refusal = { code: INVALID_ENCRYPTED_CONTENT };
          continue;
        }
        if (request.kind === 'responses') {
          refusal = matchResponses(index++, match[1], payload);
          if (refusal === undefined) return undefined;
        } else if (request.kind === 'messages') {
          if (refusal || match[1] !== 'error') return undefined;
          const { error } = messagesError.parse(payload);
          refusal = {
            code: 'details' in error && error.details ? error.details.error_code : error.type,
          };
        } else {
          if (refusal || match[1] || !isRecord(payload) || !payload.error) return undefined;
          const rejection = encryptedReasoning && encryptedReasoningError.safeParse(payload);
          if (rejection && rejection.success) refusal = rejection.data.error;
          else {
            const { error } = chatError.parse(payload);
            refusal = { code: String(error.code) };
          }
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    stop();
  }
}
