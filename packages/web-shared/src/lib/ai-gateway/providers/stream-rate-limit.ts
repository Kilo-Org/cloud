import * as z from 'zod';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

// Responses snapshots can repeat the entire tool catalogue. Bound both the queued bytes on
// the original response and the wait before handing a normal stream to the caller.
const MAX_PROBE_BYTES = 128 * 1024;
const MAX_PROBE_CHUNKS = 512;
const MAX_PROBE_MS = 250;

function onlyZeroCounters(value: unknown): boolean {
  return value === 0 || (isRecord(value) && Object.values(value).every(onlyZeroCounters));
}

const openAiLimit = z.strictObject({
  type: z.enum(['tokens', 'requests']),
  code: z.literal('rate_limit_exceeded'),
  message: z.string(),
  param: z.null().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

const chatLimit = z.strictObject({ error: openAiLimit });
const messagesLimit = z.strictObject({
  type: z.literal('error'),
  error: z.strictObject({ type: z.literal('rate_limit_error'), message: z.string() }),
  request_id: z.string().optional(),
});

// Allow echoed request configuration, but don't silently strip new response fields which
// could carry generated content or additional accounting outside `output` and `usage`.
const emptyResponse = z.strictObject({
  id: z.string().min(1),
  object: z.literal('response'),
  background: z.literal(false),
  output: z.tuple([]),
  usage: z.null(),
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
const responseEvents = [
  z.strictObject({
    type: z.literal('response.created'),
    sequence_number: z.literal(0),
    response: progress,
  }),
  z.strictObject({
    type: z.literal('response.in_progress'),
    sequence_number: z.literal(1),
    response: progress,
  }),
  z.strictObject({ type: z.literal('error'), sequence_number: z.literal(2), error: openAiLimit }),
  z.strictObject({
    type: z.literal('response.failed'),
    sequence_number: z.literal(3),
    response: emptyResponse.extend({ status: z.literal('failed'), error: openAiLimit }),
  }),
];

/**
 * Match the wire protocol, not the credential or gateway. Messages and Chat Completions must
 * contain only a rate-limit error (even message_start can report input usage). Responses can
 * also send empty lifecycle snapshots. Require clean EOF: a trailing failed snapshot can still
 * report usage. Reject anything outside these sequences, including partial SSE frames.
 */
export async function readStreamRateLimit(
  request: GatewayRequest,
  response: Response,
  signal?: AbortSignal
): Promise<'rate_limit_exceeded' | 'rate_limit_error' | undefined> {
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
  const timer = setTimeout(stop, MAX_PROBE_MS);
  signal?.addEventListener('abort', stop);
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let pending = '';
    let index = 0;
    let id: string | undefined;
    let limitType: 'tokens' | 'requests' | undefined;
    for (let chunk = 0; !stopped && chunk < MAX_PROBE_CHUNKS; chunk++) {
      const { done, value } = await reader.read();
      if (done) {
        if (stopped || pending || decoder.decode()) return undefined;
        if (request.kind === 'responses' ? index < 3 : index !== 1) return undefined;
        return request.kind === 'messages' ? 'rate_limit_error' : 'rate_limit_exceeded';
      }
      size += value.byteLength;
      if (size > MAX_PROBE_BYTES) return undefined;
      const frames = (pending + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
      pending = frames.pop() ?? '';
      for (const frame of frames) {
        // A keep-alive can precede the refusal. Never skip a frame that also has data lines.
        if (frame.startsWith(':') && frame.split(/\r\n|\r|\n/).every(line => line.startsWith(':')))
          continue;
        const match = /^(?:event: ([\w.]+)\r?\n)?data: ([^\r\n]+)$/.exec(frame);
        if (!match) return undefined;
        const payload: unknown = JSON.parse(match[2]);
        if (request.kind !== 'responses') {
          if (index++ !== 0) return undefined;
          if (request.kind === 'messages') {
            if (match[1] !== 'error' || !messagesLimit.safeParse(payload).success) return undefined;
          } else if (match[1] || !chatLimit.safeParse(payload).success) return undefined;
          continue;
        }
        const event = responseEvents[index++]?.safeParse(payload);
        if (!event?.success || event.data.type !== match[1]) return undefined;
        if ('response' in event.data) {
          id ??= event.data.response.id;
          if (id !== event.data.response.id) return undefined;
          if (event.data.response.error && event.data.response.error.type !== limitType)
            return undefined;
        } else {
          limitType = event.data.error.type;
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
