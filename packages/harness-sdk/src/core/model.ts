import { Context, Data, type Effect, Stream } from 'effect';
import type { CatalogError, ModelFacts } from './catalog.js';
import type { Prompt } from './prompt.js';
import type { ToolCall, ToolDefinition, ToolResult } from './tool.js';

/**
 * How hard the model should think. The model SDKs and the gateway spell the
 * levels this way; `none` asks a reasoning model not to think at all.
 *
 * This is not `maxTokens`. `maxTokens` is a wall the server enforces and the
 * model cannot see; effort is a dial the model itself follows. A reasoning
 * model spends its thinking out of `maxTokens`, so a low wall and a high effort
 * together produce no answer at all.
 */
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type Effort = (typeof EFFORTS)[number];

/**
 * The Chat Completions field that carries the output token limit. Most providers
 * use `max_completion_tokens`; some older endpoints still expect `max_tokens`.
 */
const completionTokenFields = ['max_completion_tokens', 'max_tokens'] as const;
type CompletionTokenField = (typeof completionTokenFields)[number];
const defaultCompletionTokenField: CompletionTokenField = completionTokenFields[0];

/**
 * What the model was asked. `model` and `effort` are part of the cache key.
 * `maxTokens` is not: it never reaches the rendered prefix, so it may vary from
 * one call to the next at no cost.
 */
interface ModelRequest {
  readonly prompt: Prompt;
  readonly model: string;
  readonly maxTokens: number;
  readonly effort?: Effort;
  /** Groups the requests of one session onto one cache entry. Use the session id. */
  readonly cacheKey?: string;
  /**
   * The tools the model may ask for. Every shape puts these in front of the
   * messages, so they are part of the cached prefix and must not change within
   * a session. A request that offers none omits the field rather than sending
   * an empty list, which some shapes refuse.
   */
  readonly tools?: readonly ToolDefinition[];
}

/**
 * Token counts for one reply. `cacheReadTokens / (cacheReadTokens + inputTokens)`
 * is the cache hit ratio, which must stay above 95 percent.
 *
 * `cost` is what the provider says the reply cost, in US dollars. It is absent
 * when the provider said nothing, which is not the same as free: the Kilo
 * gateway sends it for a paid model and leaves it out for a free one, and most
 * other providers never send it. Nothing here estimates it from a price list.
 */
interface ModelUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly cost?: number;
}

/**
 * Why the model stopped talking.
 *
 * `end` is a finished answer. `maxTokens` is a wall: the answer stops
 * mid-sentence, and a caller that treats it as finished stores half a thought
 * and builds every later request on it. `refusal` is the model declining.
 * `tools` is the model waiting on a tool it asked for, which is the one reason
 * that is not the end of anything: the loop answers the calls and asks again.
 * `unknown` is a shape that reported nothing, which is not an error.
 */
type StopReason = 'end' | 'maxTokens' | 'refusal' | 'tools' | 'unknown';

/**
 * A model call failed. `status` is the HTTP status when the transport has one.
 *
 * `stream` is the one that arrives after the answer started. Every shape may
 * report a failure part way through a stream that it would have reported as a
 * status had the call not been streamed, so the answer already in the caller's
 * hands is a fragment. It is a reason of its own because the caller has
 * something to throw away, which is true of no other one.
 */
class ModelError extends Data.TaggedError('harness/ModelError')<{
  readonly reason: 'transport' | 'status' | 'body' | 'unsupported' | 'stream';
  readonly status?: number;
  readonly cause: unknown;
}> {}

/**
 * One piece of a streamed reply. The last event of a stream is always `done`.
 *
 * `reasoning` is the model thinking aloud. It is a separate kind because it is
 * not the answer: a caller shows it apart from the answer, or not at all.
 *
 * The signature arrives on its own `reasoning` event, after the thinking and
 * with no text, because that is how the provider streams it. A shape that
 * issues no signature sends none, and that thinking cannot be replayed.
 */
type ModelEvent =
  | { readonly kind: 'delta'; readonly text: string }
  | { readonly kind: 'reasoning'; readonly text: string; readonly signature?: string }
  /** Thinking the provider encrypted. There is nothing here to show a reader. */
  | { readonly kind: 'redacted'; readonly data: string }
  /**
   * A tool the model asked for, whole. It arrives as its block closes and not
   * at the end of the stream, so the tool starts while the model is still
   * writing the next call.
   *
   * The arguments stream in pieces on every shape. The transport collects them,
   * because collecting them is reading the wire; nothing above it ever sees
   * half a call.
   */
  | { readonly kind: 'toolCall'; readonly call: ToolCall }
  /**
   * What a tool gave back. The session makes this one, not the transport: a
   * harness shows what its tools did, and reading the transcript back after
   * every round to find out is worse than being told.
   */
  | { readonly kind: 'toolResult'; readonly result: ToolResult }
  | {
      readonly kind: 'done';
      readonly usage: ModelUsage;
      readonly stop: StopReason;
      /** The model the provider served, when reported; not the next request's target. */
      readonly model?: string;
    };

const zeroUsage: ModelUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

/**
 * The cost of two parts together. A part that reported none adds nothing, and
 * the sum stays absent only when neither reported one: a caller has to be able
 * to tell a session nobody priced from a session that cost nothing.
 */
const costOf = (held: number | undefined, part: number | undefined): { readonly cost?: number } =>
  held === undefined && part === undefined ? {} : { cost: (held ?? 0) + (part ?? 0) };

const addUsage = (held: ModelUsage, part: ModelUsage): ModelUsage => ({
  inputTokens: held.inputTokens + part.inputTokens,
  outputTokens: held.outputTokens + part.outputTokens,
  cacheReadTokens: held.cacheReadTokens + part.cacheReadTokens,
  cacheWriteTokens: held.cacheWriteTokens + part.cacheWriteTokens,
  ...costOf(held.cost, part.cost),
});

/** One catalog answer, success or failure, for a question. */
type FactsOutcome =
  | { readonly ok: true; readonly facts: ModelFacts }
  | { readonly ok: false; readonly error: CatalogError };

/**
 * Sends an assembled prompt and streams the reply. Transport only: a plugin
 * must not build or change the prompt, because a changed prefix drops the cache.
 *
 * Streaming is the only way in. Every caller inside the harness wants the reply
 * as it arrives, and a second non-streaming path would be a second parsing of
 * every shape, exercised by one caller and free to disagree with this one.
 */
interface ModelClientService {
  readonly stream: (
    request: ModelRequest,
    /** Catalog facts already resolved for this question, when the caller has them. */
    facts?: FactsOutcome
  ) => Stream.Stream<ModelEvent, ModelError>;
}

class ModelClient extends Context.Service<ModelClient, ModelClientService>()(
  'harness/ModelClient'
) {}

/**
 * What the model said, once it has said all of it.
 *
 * A stream of events is what a harness wants — it shows the words as they
 * arrive, and it shows the tools it ran. Something that only wants the answer
 * has to fold the stream, keeping the deltas and dropping everything else, and
 * that fold was written out by hand in twelve of this package's own live runs
 * before it was written here.
 *
 * It keeps the words and nothing else. Thinking is not the answer, a tool call
 * is not the answer, and a round that called a tool contributes whatever the
 * model said after it — which is why this is a fold over the whole stream and
 * not a read of the last event.
 */
const said = <E, R>(answer: Stream.Stream<ModelEvent, E, R>): Effect.Effect<string, E, R> =>
  Stream.runFold(
    answer,
    () => '',
    (held: string, event) => (event.kind === 'delta' ? held + event.text : held)
  );

export type {
  CompletionTokenField,
  Effort,
  FactsOutcome,
  ModelClientService,
  ModelEvent,
  ModelRequest,
  ModelUsage,
  StopReason,
};
export {
  addUsage,
  completionTokenFields,
  defaultCompletionTokenField,
  EFFORTS,
  ModelClient,
  ModelError,
  said,
  zeroUsage,
};
