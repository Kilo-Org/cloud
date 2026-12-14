import * as z from 'zod';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

// Responses snapshots can repeat the entire tool catalogue. Bound both the queued bytes on
// the original response and the wait before handing a normal stream to the caller.
const MAX_PROBE_BYTES = 128 * 1024;
const MAX_PROBE_CHUNKS = 512;
const MAX_PROBE_MS = 1_000;

function onlyZeroCounters(value: unknown): boolean {
  return value === 0 || (isRecord(value) && Object.values(value).every(onlyZeroCounters));
}

const tokenLimit = z.strictObject({
  type: z.literal('tokens'),
  code: z.literal('rate_limit_exceeded'),
  message: z.string(),
  param: z.null().optional(),
  headers: z.record(z.string(), z.string()).optional(),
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
const events = [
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
  z.strictObject({ type: z.literal('error'), sequence_number: z.literal(2), error: tokenLimit }),
  z.strictObject({
    type: z.literal('response.failed'),
    sequence_number: z.literal(3),
    response: emptyResponse.extend({ status: z.literal('failed'), error: tokenLimit }),
  }),
];

/**
 * Only accept ChatGPT's token admission refusal, never infer a safe retry from missing usage
 * or a lack of text deltas. Require clean EOF: a trailing failed snapshot can still report
 * usage. Reject anything outside the exact event sequence, including partial SSE frames.
 */
export async function isChatGptStreamRateLimit(
  response: Response,
  signal?: AbortSignal
): Promise<boolean> {
  if (
    response.status !== 200 ||
    !response.body ||
    signal?.aborted ||
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream'
  )
    return false;

  // Probe a tee so a timeout, read error, or unavailable next route preserves the original bytes.
  const reader = response.clone().body?.getReader();
  if (!reader) return false;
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
    for (let chunk = 0; !stopped && chunk < MAX_PROBE_CHUNKS; chunk++) {
      const { done, value } = await reader.read();
      if (done) return !stopped && index >= 3 && !pending && !decoder.decode();
      size += value.byteLength;
      if (size > MAX_PROBE_BYTES) return false;
      const frames = (pending + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
      pending = frames.pop() ?? '';
      for (const frame of frames) {
        const match = /^event: ([\w.]+)\r?\ndata: ([^\r\n]+)$/.exec(frame);
        const schema = events[index++];
        if (!match || !schema) return false;
        const event = schema.safeParse(JSON.parse(match[2]));
        if (!event.success || event.data.type !== match[1]) return false;
        if ('response' in event.data) {
          id ??= event.data.response.id;
          if (id !== event.data.response.id) return false;
        }
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    stop();
  }
}
